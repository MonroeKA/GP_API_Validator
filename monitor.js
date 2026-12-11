#!/usr/bin/env node
// API / SDK / developer-portal drift monitor.
//
// Every run:
//   1. Auto-discovers every operation in the developer portal's API reference nav
//      and downloads each page's published OpenAPI document.
//   2. docs-change   - diffs those docs against the committed baseline (baseline/).
//   3. nav-vs-spec   - checks the portal nav agrees with the published OpenAPI spec.
//   4. docs-vs-sdk   - statically scans the pinned Node.js/PHP/Java SDKs for new gaps
//                      vs the documented endpoints/request fields.
//   5. sdk-release   - flags SDK releases newer than the versions the validator pins.
//   6. docs-vs-api   - live-tests safe operations against the sandbox (status codes,
//                      documented error_code values, undocumented response fields)
//                      and checks each SDK can authenticate.
//
// Exit codes: 0 no drift, 1 drift found, 2 the monitor itself could not run.
//
//   node monitor.js                      # full run, compare to baseline/
//   node monitor.js --update-baseline    # accept current docs/SDK state as the new baseline
//   node monitor.js --only links,accounts --skip-live
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { withPortalBrowser, discoverApiOperations, downloadOpenApiSpec, portalOperationUrl } from './lib/portal.js';
import { buildDocsSnapshot, hashValue, listOperations, operationToExtractedData } from './lib/spec.js';
import { collectSdkState } from './lib/sdk.js';
import { lifecycleToLiveResult, runSandboxTransactionLifecycle } from './lib/transaction-lifecycle.js';
import {
    CATEGORIES, diffDocs, diffNavVsSpec, diffSdks, liveTestFindings, sdkVerificationFindings,
    applyIgnores, groupFindingsByKey
} from './lib/drift.js';
import { generateFreshToken, loadEnvVars, validateSdkConfiguration, testAllSnippets, verifyAllGlobalPaymentsSdks } from './lib/pipeline.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXIT_OK = 0;
const EXIT_DRIFT = 1;
const EXIT_INFRA_ERROR = 2;

function printHelp() {
    console.log(`GP API drift monitor

Usage: node monitor.js [options]

Options:
  --update-baseline         Write the current docs + SDK state to the baseline directory (accept drift)
  --baseline-dir <path>     Baseline directory (default: baseline)
  --config <path>           Monitor config (default: monitor.config.json)
  --only <slug,slug>        Only check these API reference pages (e.g. links,accounts)
  --skip-live               Skip live sandbox API tests and SDK authentication checks
  --skip-sdk                Skip SDK release/coverage checks
  --out <path>              JSON report (default: results/drift-report.json)
  --junit <path>            JUnit XML report (default: results/drift-report.junit.xml)
  --markdown <path>         Markdown summary (default: results/drift-summary.md)
  --specs-dir <path>        Where to save downloaded OpenAPI documents (default: results/specs)
  --proposed-baseline-dir <path>
                            Also write the current docs + SDK state here (used by CI to open a baseline-update PR)
  --live-timeout-ms <n>     Per-operation live test timeout (default: 180000)
  --report-only             Exit 0 even when drift is found
  --verbose                 Show the live tester's per-request logging
  -h, --help                Show this help
`);
}

function parseArgs(argv) {
    const args = {
        updateBaseline: false,
        baselineDir: 'baseline',
        config: 'monitor.config.json',
        only: null,
        skipLive: false,
        skipSdk: false,
        out: 'results/drift-report.json',
        junit: 'results/drift-report.junit.xml',
        markdown: 'results/drift-summary.md',
        specsDir: 'results/specs',
        proposedBaselineDir: null,
        liveTimeoutMs: 180_000,
        reportOnly: false,
        verbose: false,
        help: false
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => {
            if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
            return argv[++i];
        };
        switch (arg) {
            case '--update-baseline': args.updateBaseline = true; break;
            case '--baseline-dir': args.baselineDir = next(); break;
            case '--config': args.config = next(); break;
            case '--only': args.only = next().split(',').map(s => s.trim()).filter(Boolean); break;
            case '--skip-live': args.skipLive = true; break;
            case '--skip-sdk': args.skipSdk = true; break;
            case '--out': args.out = next(); break;
            case '--junit': args.junit = next(); break;
            case '--markdown': args.markdown = next(); break;
            case '--specs-dir': args.specsDir = next(); break;
            case '--proposed-baseline-dir': args.proposedBaselineDir = next(); break;
            case '--live-timeout-ms': args.liveTimeoutMs = Number(next()); break;
            case '--report-only': args.reportOnly = true; break;
            case '--verbose': args.verbose = true; break;
            case '-h': case '--help': args.help = true; break;
            default: throw new Error(`Unknown argument: ${arg}`);
        }
    }
    return args;
}

const resolvePath = p => path.resolve(process.cwd(), p);
const log = (...parts) => console.error(...parts);

async function readJsonIfExists(file, fallback) {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return fallback;
        throw new Error(`Could not read ${file}: ${error.message}`);
    }
}

async function writeJson(file, value) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function loadBaseline(baselineDir) {
    const docsDir = path.join(baselineDir, 'docs');
    const docs = {};
    try {
        for (const file of (await fs.readdir(docsDir)).filter(name => name.endsWith('.json')).sort()) {
            const snapshot = JSON.parse(await fs.readFile(path.join(docsDir, file), 'utf8'));
            docs[snapshot.slug] = snapshot;
        }
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const nav = await readJsonIfExists(path.join(baselineDir, 'nav.json'), null);
    const sdk = await readJsonIfExists(path.join(baselineDir, 'sdk.json'), null);
    return { docs, nav, sdk, exists: Object.keys(docs).length > 0 };
}

async function writeBaseline(baselineDir, { docs, nav, sdk }, { fullRun }) {
    const docsDir = path.join(baselineDir, 'docs');
    await fs.mkdir(docsDir, { recursive: true });
    if (fullRun) {
        for (const file of await fs.readdir(docsDir)) {
            if (file.endsWith('.json') && !docs[file.replace(/\.json$/, '')]) await fs.rm(path.join(docsDir, file));
        }
        await writeJson(path.join(baselineDir, 'nav.json'), nav);
    }
    for (const [slug, snapshot] of Object.entries(docs)) {
        await writeJson(path.join(docsDir, `${slug}.json`), snapshot);
    }
    if (sdk) {
        const compact = Object.fromEntries(Object.entries(sdk).map(([id, state]) => [id, {
            language: state.language,
            packageName: state.packageName,
            pinnedVersion: state.pinnedVersion,
            coverage: Object.fromEntries(Object.entries(state.coverage || {}).sort(([a], [b]) => a.localeCompare(b)))
        }]));
        await writeJson(path.join(baselineDir, 'sdk.json'), compact);
    }
}

function withTimeout(promise, timeoutMs, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function selectLiveTestOperations(operations, liveConfig = {}) {
    const include = new Set(liveConfig.include || []);
    const exclude = new Set(liveConfig.exclude || []);
    return operations.filter(op => !exclude.has(op.key)
        && (include.has(op.key) || (op.method === 'GET' && !op.path.includes('{'))));
}

async function runLiveTests(specs, liveConfig, args) {
    const candidates = [];
    for (const [slug, spec] of Object.entries(specs)) {
        for (const op of listOperations(spec, slug)) candidates.push({ ...op, spec });
    }
    const selected = selectLiveTestOperations(candidates, liveConfig);
    log(`🧪 Live-testing ${selected.length} operation(s) against the sandbox...`);

    const results = [];
    for (const op of selected) {
        const extractedData = operationToExtractedData(op.spec, op, portalOperationUrl(op.slug, op.operationId));
        const entry = { key: op.key, method: op.method, path: op.path, testResults: null, error: null };
        try {
            entry.testResults = await withTimeout(testAllSnippets(extractedData, { verifySdks: false }), args.liveTimeoutMs, `Live test of ${op.key}`);
        } catch (error) {
            entry.error = error.message;
        }
        results.push(entry);
        log(`   ${entry.error ? '💥' : '•'} ${op.method} ${op.path}`);
    }
    return results;
}

async function runPaymentLifecycle(spec, config, args) {
    const operation = listOperations(spec, 'transactions')
        .find(op => op.operationId === 'createSaleOrRefundTransaction');
    if (!operation) throw new Error('The published transactions spec has no sale operation');

    const extractedData = operationToExtractedData(
        spec,
        operation,
        portalOperationUrl('transactions', operation.operationId)
    );
    const saleExample = Object.entries(extractedData.requestExamples)
        .find(([name, example]) => /MOTO/i.test(name) && example.body?.payment_method?.card?.number)?.[1];
    if (!saleExample) throw new Error('The published transactions spec has no documented CNP MOTO sale example');

    const tokenData = await generateFreshToken();
    return runSandboxTransactionLifecycle({
        saleExample,
        tokenData,
        amount: config.paymentLifecycle?.amount ?? '100',
        timeoutMs: args.liveTimeoutMs
    });
}

function summarizeLiveResult(live) {
    const scenarios = [];
    for (const [example, exampleResult] of Object.entries(live.testResults?.exampleTests || {})) {
        for (const [code, result] of Object.entries(exampleResult.statusCodeTests || {})) {
            scenarios.push({
                example,
                code,
                actualCode: result.actualCode,
                outcome: result.skipped ? 'skipped' : result.matched ? 'matched' : 'mismatch',
                note: result.skipReason || result.contentValidationNote || result.error || null,
                undocumentedResponseFields: result.undocumentedResponseFields || []
            });
        }
    }
    return { key: live.key, method: live.method, path: live.path, error: live.error, blockedByPermissions: live.blockedByPermissions || [], scenarios };
}

function summarizePaymentLifecycle(lifecycle) {
    if (!lifecycle) return null;
    return {
        reference: lifecycle.reference || null,
        amount: lifecycle.amount || null,
        currency: lifecycle.currency || null,
        blockedByPermissions: !!lifecycle.blockedByPermissions,
        error: lifecycle.error || null,
        steps: (lifecycle.steps || []).map(step => ({
            name: step.name,
            statusCode: step.statusCode,
            outcome: step.skipped ? 'skipped' : step.matched ? 'matched' : 'mismatch',
            errorCode: step.errorCode || null,
            note: step.note || null
        }))
    };
}

function xmlEscape(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildJUnit(coveredKeys, groups) {
    const cases = [...coveredKeys].sort().map(key => {
        const items = groups.get(key) || [];
        if (items.length === 0) return `    <testcase classname="gp-drift" name="${xmlEscape(key)}" />`;
        const message = items.map(item => `[${item.category}] ${item.title}`).join('; ');
        const body = items.map(item => [`[${item.category}/${item.severity}] ${item.title}`, ...item.details.map(d => `  - ${d}`)].join('\n')).join('\n');
        return `    <testcase classname="gp-drift" name="${xmlEscape(key)}">\n      <failure message="${xmlEscape(message)}">${xmlEscape(body)}</failure>\n    </testcase>`;
    });
    const failures = [...coveredKeys].filter(key => groups.has(key)).length;
    return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="gp-api-drift" tests="${coveredKeys.size}" failures="${failures}" errors="0">\n${cases.join('\n')}\n</testsuite>\n`;
}

function buildMarkdown(report) {
    const lines = ['# GP API drift report', '', `Run: ${report.timestamp}`, ''];
    const { summary } = report;
    lines.push(`**${summary.findings} finding(s)** across **${summary.keysWithDrift}** item(s) — ${summary.operations} documented operations on ${summary.apiPages} API pages checked.`, '');
    if (!report.baseline.exists) lines.push('> ⚠️ No baseline found — docs/SDK changes were not diffed. Run `node monitor.js --update-baseline` and commit `baseline/`.', '');

    lines.push('| Category | Findings |', '|---|---|');
    for (const [category, label] of Object.entries(CATEGORIES)) {
        lines.push(`| ${label} (\`${category}\`) | ${summary.byCategory[category] || 0} |`);
    }
    lines.push('');

    if (report.sdks) {
        lines.push('## SDKs', '', '| SDK | Pinned | Latest | Endpoints not referenced | Request-field gaps |', '|---|---|---|---|---|');
        for (const sdk of Object.values(report.sdks)) {
            lines.push(`| ${sdk.language} (\`${sdk.packageName}\`) | ${sdk.pinnedVersion ?? '?'} | ${sdk.latestVersion ?? '?'} | ${sdk.endpointsNotReferenced} | ${sdk.fieldGaps} |`);
        }
        lines.push('');
    }
    if (report.paymentLifecycle) {
        const lifecycle = report.paymentLifecycle;
        lines.push('## Sandbox transaction lifecycle', '');
        if (lifecycle.error) lines.push(`Could not run: ${lifecycle.error}`, '');
        else {
            lines.push(`Sale → retrieve → refund: ${lifecycle.amount || '?'} ${lifecycle.currency || ''} (sandbox reference \`${lifecycle.reference || 'not created'}\`)`, '');
            lines.push('| Step | Result | HTTP | Note |', '|---|---|---:|---|');
            for (const step of lifecycle.steps) {
                lines.push(`| ${step.name} | ${step.outcome} | ${step.statusCode ?? '—'} | ${step.note || step.errorCode || ''} |`);
            }
            if (lifecycle.blockedByPermissions) lines.push('', '> Sandbox app lacks permission; no sale was created.');
            lines.push('');
        }
    }

    const groups = groupFindingsByKey(report.findings);
    if (groups.size > 0) lines.push('## Findings', '');
    for (const [key, items] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
        lines.push(`### \`${key}\``);
        for (const item of items) {
            lines.push(`- **[${item.category} / ${item.severity}]** ${item.title}`);
            item.details.forEach(detail => lines.push(`  - ${detail}`));
        }
        lines.push('');
    }
    const blocked = report.liveTests.filter(live => live.blockedByPermissions.length > 0);
    if (blocked.length > 0) {
        lines.push('## Not verified: sandbox app lacks permission', '');
        blocked.forEach(live => lines.push(`- \`${live.key}\` (${live.method} ${live.path})`));
        lines.push('');
    }
    if (report.ignored.length > 0) {
        lines.push('## Ignored (monitor.config.json)', '');
        report.ignored.forEach(item => lines.push(`- \`${item.key}\` [${item.category}] ${item.title} — ${item.ignoredReason}`));
    }
    return `${lines.join('\n')}\n`;
}

async function main() {
    let args;
    try {
        args = parseArgs(process.argv.slice(2));
    } catch (error) {
        console.error(`❌ ${error.message}. Run with --help for usage.`);
        return EXIT_INFRA_ERROR;
    }
    if (args.help) {
        printHelp();
        return EXIT_OK;
    }

    const config = await readJsonIfExists(resolvePath(args.config), {});
    const baselineDir = resolvePath(args.baselineDir);
    const baseline = await loadBaseline(baselineDir);
    const fullRun = !args.only;
    const findings = [];
    const coveredKeys = new Set(['portal']);
    const specs = {};
    const attemptedSlugs = new Set();
    let navOperations = [];
    let liveChecksPerformed = false;
    let sdkVerificationPerformed = false;
    let portalDiscoveryPerformed = false;

    const originalConsoleLog = console.log;
    if (!args.verbose) console.log = () => {};

    try {
        log('🔎 Discovering API reference pages from the developer portal...');
        portalDiscoveryPerformed = true;
        try {
            await withPortalBrowser(async browser => {
                navOperations = await discoverApiOperations(browser);
                const slugs = [...new Set(navOperations.map(op => op.slug))].filter(slug => !args.only || args.only.includes(slug));
                log(`   ${navOperations.length} operations across ${slugs.length} page(s)`);
                for (const slug of slugs) {
                    attemptedSlugs.add(slug);
                    coveredKeys.add(`api:${slug}`);
                    try {
                        specs[slug] = await downloadOpenApiSpec(browser, slug);
                        log(`   ✓ /api/${slug}`);
                    } catch (error) {
                        findings.push({ id: `spec-${slug}`, key: `api:${slug}`, category: 'monitor-error', severity: 'breaking', title: `Could not download the OpenAPI document for /api/${slug}`, details: [error.message] });
                        log(`   ✗ /api/${slug}: ${error.message}`);
                    }
                }
            });
        } catch (error) {
            findings.push({ id: 'portal-discovery', key: 'portal', category: 'monitor-error', severity: 'breaking', title: 'Developer portal API discovery failed — the portal structure may have changed', details: [error.message] });
        }

        if (Object.keys(specs).length > 0) {
            const specsDir = resolvePath(args.specsDir);
            await fs.mkdir(specsDir, { recursive: true });
            for (const [slug, spec] of Object.entries(specs)) {
                await fs.writeFile(path.join(specsDir, `${slug}.openapi.json`), JSON.stringify(spec, null, 2));
            }
        }

        const currentDocs = Object.fromEntries(Object.entries(specs).map(([slug, spec]) => [slug, buildDocsSnapshot(spec, slug)]));
        for (const snapshot of Object.values(currentDocs)) {
            Object.keys(snapshot.operations).forEach(key => coveredKeys.add(key));
        }
        // Operations removed since the baseline still need a covered key so their issues can close/open.
        for (const [slug, snapshot] of Object.entries(baseline.docs)) {
            if (currentDocs[slug]) Object.keys(snapshot.operations).forEach(key => coveredKeys.add(key));
        }
        navOperations.filter(op => currentDocs[op.slug]).forEach(op => coveredKeys.add(`${op.slug}#${op.operationId}`));

        const discoveryFailed = Object.keys(specs).length === 0;
        if (!discoveryFailed) {
            if (baseline.exists) {
                findings.push(...diffDocs(baseline.docs, currentDocs, { fullRun }));
            }
            findings.push(...diffNavVsSpec(navOperations, currentDocs));
        }

        let sdkState = null;
        if (!args.skipSdk && !discoveryFailed) {
            log('📦 Checking SDK releases and coverage...');
            sdkState = await collectSdkState(currentDocs);
            Object.keys(sdkState).forEach(id => coveredKeys.add(`sdk:${id}`));
            findings.push(...diffSdks(baseline.sdk || {}, sdkState, currentDocs).filter(item => baseline.sdk || item.category !== 'docs-vs-sdk'));
        }

        let liveResults = [];
        let paymentLifecycle = null;
        if (!args.skipLive && !discoveryFailed && !args.updateBaseline) {
            const configErrors = validateSdkConfiguration(await loadEnvVars());
            if (configErrors.length > 0) {
                log(`⚠️  Skipping live tests: ${configErrors.join('; ')}`);
            } else {
                liveResults = await runLiveTests(specs, config.liveTest, args);
                liveChecksPerformed = true;
                if (specs.transactions && config.paymentLifecycle?.enabled !== false) {
                    try {
                        paymentLifecycle = await runPaymentLifecycle(specs.transactions, config, args);
                    } catch (error) {
                        paymentLifecycle = { error: error.message, steps: [] };
                    }
                    const lifecycleResult = paymentLifecycle.steps.length > 0
                        ? lifecycleToLiveResult(paymentLifecycle)
                        : {
                            key: 'transactions#createSaleOrRefundTransaction',
                            method: 'POST',
                            path: '/transactions (sandbox sale → retrieve → refund)',
                            error: paymentLifecycle.error,
                            testResults: null
                        };
                    liveResults.push(lifecycleResult);
                }
                findings.push(...liveTestFindings(liveResults));
                log('🔐 Verifying SDK authentication...');
                findings.push(...sdkVerificationFindings(await verifyAllGlobalPaymentsSdks()));
                sdkVerificationPerformed = true;
            }
        }

        const { kept, ignored } = applyIgnores(findings, config.ignore);
        // Only report findings for things this run actually checked.
        const reportFindings = kept.filter(item => coveredKeys.has(item.key));
        const groups = groupFindingsByKey(reportFindings);
        const categoryCoverage = {};
        const cover = (key, category) => {
            if (!categoryCoverage[key]) categoryCoverage[key] = new Set();
            categoryCoverage[key].add(category);
        };
        if (portalDiscoveryPerformed) cover('portal', 'monitor-error');
        for (const [slug, snapshot] of Object.entries(currentDocs)) {
            if (baseline.exists) cover(`api:${slug}`, 'docs-change');
            for (const key of Object.keys(snapshot.operations)) {
                if (baseline.exists) cover(key, 'docs-change');
                cover(key, 'nav-vs-spec');
                if (sdkState) cover(key, 'docs-vs-sdk');
            }
        }
        if (baseline.exists) {
            for (const [slug, snapshot] of Object.entries(baseline.docs)) {
                if (currentDocs[slug]) {
                    cover(`api:${slug}`, 'docs-change');
                    for (const key of Object.keys(snapshot.operations)) cover(key, 'docs-change');
                } else if (fullRun) {
                    coveredKeys.add(`api:${slug}`);
                    cover(`api:${slug}`, 'docs-change');
                }
            }
        }
        for (const slug of attemptedSlugs) cover(`api:${slug}`, 'monitor-error');
        for (const id of Object.keys(sdkState || {})) {
            cover(`sdk:${id}`, 'sdk-release');
            cover(`sdk:${id}`, 'monitor-error');
            if (sdkVerificationPerformed) cover(`sdk:${id}`, 'sdk-verification');
        }
        if (liveChecksPerformed) {
            for (const live of liveResults) cover(live.key, 'docs-vs-api');
        }

        const byCategory = {};
        reportFindings.forEach(item => { byCategory[item.category] = (byCategory[item.category] || 0) + 1; });
        const report = {
            tool: 'gp-api-drift-monitor',
            timestamp: new Date().toISOString(),
            fullRun,
            baseline: { exists: baseline.exists, dir: path.relative(process.cwd(), baselineDir) || '.' },
            summary: {
                apiPages: Object.keys(currentDocs).length,
                operations: Object.values(currentDocs).reduce((n, snapshot) => n + Object.keys(snapshot.operations).length, 0),
                findings: reportFindings.length,
                keysWithDrift: groups.size,
                byCategory,
                liveTested: liveResults.length
            },
            coveredKeys: [...coveredKeys].sort(),
            categoryCoverage: Object.fromEntries(Object.entries(categoryCoverage)
                .map(([key, categories]) => [key, [...categories].sort()])),
            findings: reportFindings.map(({ operation, ...rest }) => ({
                ...rest,
                ...(operation ? { docsUrl: portalOperationUrl(operation.slug, operation.operationId), method: operation.method, path: operation.path } : {})
            })),
            ignored: ignored.map(({ operation, ...rest }) => rest),
            liveTests: liveResults.map(summarizeLiveResult),
            paymentLifecycle: summarizePaymentLifecycle(paymentLifecycle),
            sdks: sdkState && Object.fromEntries(Object.entries(sdkState).map(([id, state]) => [id, {
                language: state.language,
                packageName: state.packageName,
                pinnedVersion: state.pinnedVersion,
                latestVersion: state.latestVersion,
                endpointsNotReferenced: Object.values(state.coverage || {}).filter(c => !c.endpointReferenced).length,
                fieldGaps: Object.values(state.coverage || {}).reduce((n, c) => n + c.missingFields.length, 0),
                errors: state.errors
            }]))
        };

        await writeJson(resolvePath(args.out), report);
        await fs.writeFile(resolvePath(args.junit), buildJUnit(coveredKeys, groups));
        await fs.writeFile(resolvePath(args.markdown), buildMarkdown(report));
        log(`\n💾 Reports: ${args.out}, ${args.junit}, ${args.markdown}`);

        if (args.proposedBaselineDir && !discoveryFailed) {
            await writeBaseline(resolvePath(args.proposedBaselineDir), { docs: currentDocs, nav: navOperations, sdk: sdkState }, { fullRun });
        }

        if (args.updateBaseline) {
            if (discoveryFailed) {
                log('❌ Not updating the baseline: no API documentation could be downloaded');
                return EXIT_INFRA_ERROR;
            }
            await writeBaseline(baselineDir, { docs: currentDocs, nav: navOperations, sdk: sdkState }, { fullRun });
            log(`📌 Baseline updated in ${path.relative(process.cwd(), baselineDir) || '.'} — review and commit it`);
            return EXIT_OK;
        }

        log(`\n📊 ${report.summary.findings} finding(s) across ${report.summary.keysWithDrift} item(s); ${report.summary.operations} operations on ${report.summary.apiPages} pages checked`);
        for (const [key, items] of groups) {
            log(`   • ${key}: ${items.map(item => `[${item.category}] ${item.title}`).join(' | ')}`);
        }

        if (discoveryFailed) return EXIT_INFRA_ERROR;
        if (reportFindings.length === 0 || args.reportOnly) return EXIT_OK;
        return EXIT_DRIFT;
    } finally {
        console.log = originalConsoleLog;
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main()
        .then(code => process.exit(code))
        .catch(error => {
            console.error('💥 Drift monitor failed:', error);
            process.exit(EXIT_INFRA_ERROR);
        });
}
