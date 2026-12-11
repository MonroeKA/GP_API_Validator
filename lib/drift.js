// Turns "what we saw last time" (committed baseline) and "what we see now" into a
// flat list of drift findings. Each finding is keyed by the thing an engineer
// would own/fix (usually one API operation), which is also the granularity used
// for GitHub issue de-duplication.
import { hashValue, stableStringify } from './spec.js';
import { compareVersions } from './sdk.js';

export const CATEGORIES = {
    'docs-change': 'Documentation changed since baseline',
    'nav-vs-spec': 'Portal navigation disagrees with published OpenAPI spec',
    'docs-vs-api': 'Live sandbox API disagrees with documentation',
    'docs-vs-sdk': 'SDK does not reference documented endpoint/fields',
    'sdk-release': 'New SDK release not yet verified',
    'sdk-verification': 'SDK failed to run against the sandbox',
    'monitor-error': 'Monitor could not complete a check'
};

const SEVERITY_RANK = { info: 0, change: 1, breaking: 2 };
const MAX_DETAIL_ITEMS = 25;

function finding(key, category, severity, title, details = [], extra = {}) {
    return { id: hashValue([key, category, title]), key, category, severity, title, details, ...extra };
}

function maxSeverity(severities) {
    return severities.reduce((best, current) => (SEVERITY_RANK[current] > SEVERITY_RANK[best] ? current : best), 'info');
}

function truncateList(items) {
    return items.length > MAX_DETAIL_ITEMS ? [...items.slice(0, MAX_DETAIL_ITEMS), `…and ${items.length - MAX_DETAIL_ITEMS} more`] : items;
}

function describeField(descriptor) {
    return descriptor.includes('!') ? `${descriptor.replace('!', '')}, required` : descriptor;
}

// Compares two flat { name: descriptor } maps. A newly required entry or a
// removed one is breaking for clients; anything else is a non-breaking change.
function diffFlatMap(label, before = {}, after = {}, { requiredAddIsBreaking = true } = {}) {
    const changes = [];
    for (const name of Object.keys(after).sort()) {
        if (!(name in before)) {
            const breaking = requiredAddIsBreaking && after[name].includes('!');
            changes.push({ severity: breaking ? 'breaking' : 'change', text: `${label} added: \`${name}\` (${describeField(after[name])})` });
        } else if (before[name] !== after[name]) {
            const nowRequired = !before[name].includes('!') && after[name].includes('!');
            changes.push({
                severity: nowRequired && requiredAddIsBreaking ? 'breaking' : 'change',
                text: `${label} changed: \`${name}\` ${describeField(before[name])} → ${describeField(after[name])}`
            });
        }
    }
    for (const name of Object.keys(before).sort()) {
        if (!(name in after)) changes.push({ severity: 'breaking', text: `${label} removed: \`${name}\` (${describeField(before[name])})` });
    }
    return changes;
}

function diffExamples(label, before = {}, after = {}) {
    const changes = [];
    for (const name of Object.keys(after)) {
        if (!(name in before)) changes.push({ severity: 'change', text: `${label} example added: "${name}"` });
        else if (before[name] !== after[name]) changes.push({ severity: 'change', text: `${label} example changed: "${name}"` });
    }
    for (const name of Object.keys(before)) {
        if (!(name in after)) changes.push({ severity: 'change', text: `${label} example removed: "${name}"` });
    }
    return changes;
}

export function diffOperation(before, after) {
    const changes = [];
    if (before.method !== after.method || before.path !== after.path) {
        changes.push({ severity: 'breaking', text: `Endpoint moved: ${before.method} ${before.path} → ${after.method} ${after.path}` });
    }
    if (before.deprecated !== after.deprecated) {
        changes.push({ severity: after.deprecated ? 'breaking' : 'change', text: after.deprecated ? 'Operation is now marked deprecated' : 'Operation is no longer deprecated' });
    }
    changes.push(...diffFlatMap('Parameter', before.parameters, after.parameters));

    if (!!before.requestBody !== !!after.requestBody) {
        changes.push({ severity: 'breaking', text: after.requestBody ? 'Request body added' : 'Request body removed' });
    }
    changes.push(...diffFlatMap('Request field', before.requestBody?.fields, after.requestBody?.fields));
    changes.push(...diffExamples('Request', before.requestBody?.examples, after.requestBody?.examples));

    const statuses = new Set([...Object.keys(before.responses || {}), ...Object.keys(after.responses || {})]);
    for (const status of [...statuses].sort()) {
        const was = before.responses?.[status];
        const now = after.responses?.[status];
        if (!was) {
            changes.push({ severity: 'change', text: `Response status ${status} documented` });
            continue;
        }
        if (!now) {
            changes.push({ severity: 'breaking', text: `Response status ${status} no longer documented` });
            continue;
        }
        // Response fields: clients must tolerate additions; removals break them.
        changes.push(...diffFlatMap(`Response ${status} field`, was.fields, now.fields, { requiredAddIsBreaking: false }));
        const addedCodes = now.errorCodes.filter(code => !was.errorCodes.includes(code));
        const removedCodes = was.errorCodes.filter(code => !now.errorCodes.includes(code));
        if (addedCodes.length) changes.push({ severity: 'change', text: `Response ${status} error_code values added: ${addedCodes.join(', ')}` });
        if (removedCodes.length) changes.push({ severity: 'change', text: `Response ${status} error_code values removed: ${removedCodes.join(', ')}` });
        changes.push(...diffExamples(`Response ${status}`, was.examples, now.examples));
    }

    if (before.summary !== after.summary) {
        changes.push({ severity: 'info', text: `Summary changed: "${before.summary}" → "${after.summary}"` });
    }
    if (before.descriptionsHash !== after.descriptionsHash) {
        changes.push({ severity: 'info', text: 'Descriptive text (summaries/descriptions) changed' });
    }
    return changes;
}

function operationLabel(operation) {
    return `${operation.method} ${operation.path}`;
}

// `baseline`/`current` are { slug: docsSnapshot }. Only slugs present in
// `current` are compared, so partial runs never report pages as removed.
export function diffDocs(baseline, current, { fullRun = true } = {}) {
    const findings = [];
    const slugs = new Set([...Object.keys(current), ...(fullRun ? Object.keys(baseline) : [])]);

    for (const slug of [...slugs].sort()) {
        const before = baseline[slug];
        const after = current[slug];
        if (!before) {
            findings.push(finding(`api:${slug}`, 'docs-change', 'change', `New API reference page: /api/${slug}`,
                Object.values(after.operations).map(op => `${operationLabel(op)} (${op.operationId})`)));
            continue;
        }
        if (!after) {
            findings.push(finding(`api:${slug}`, 'docs-change', 'breaking', `API reference page removed: /api/${slug}`,
                Object.values(before.operations).map(op => `${operationLabel(op)} (${op.operationId})`)));
            continue;
        }
        if (stableStringify(before.servers) !== stableStringify(after.servers)) {
            findings.push(finding(`api:${slug}`, 'docs-change', 'breaking', `Server URLs changed for /api/${slug}`,
                [`Before: ${before.servers.join(', ')}`, `After: ${after.servers.join(', ')}`]));
        }

        const keys = new Set([...Object.keys(before.operations), ...Object.keys(after.operations)]);
        for (const key of [...keys].sort()) {
            const was = before.operations[key];
            const now = after.operations[key];
            if (!was) {
                findings.push(finding(key, 'docs-change', 'change', `New operation documented: ${operationLabel(now)}`, [], { operation: now }));
            } else if (!now) {
                findings.push(finding(key, 'docs-change', 'breaking', `Operation removed from docs: ${operationLabel(was)}`, [], { operation: was }));
            } else {
                const changes = diffOperation(was, now);
                if (changes.length > 0) {
                    findings.push(finding(key, 'docs-change', maxSeverity(changes.map(c => c.severity)),
                        `Documentation changed: ${operationLabel(now)}`, truncateList(changes.map(c => c.text)), { operation: now }));
                }
            }
        }
    }
    return findings;
}

// Current-state check: the portal's left nav (what readers click) must match the
// OpenAPI document the same portal publishes (what tooling/codegen consumes).
export function diffNavVsSpec(navOperations, current) {
    const findings = [];
    const specByKey = new Map();
    for (const snapshot of Object.values(current)) {
        for (const operation of Object.values(snapshot.operations)) specByKey.set(operation.key, operation);
    }
    const navKeys = new Set();
    const coveredSlugs = new Set(Object.keys(current));

    for (const nav of navOperations) {
        if (!coveredSlugs.has(nav.slug)) continue;
        const key = `${nav.slug}#${nav.operationId}`;
        navKeys.add(key);
        const spec = specByKey.get(key);
        if (!spec) {
            findings.push(finding(key, 'nav-vs-spec', 'breaking', `Portal nav links to an operation missing from the OpenAPI spec: ${nav.method} "${nav.label}"`,
                [`Nav link: /api/${nav.slug}#${nav.operationId}`, 'The link does not resolve to any operationId in the exported OpenAPI.json']));
        } else if (nav.method && nav.method !== spec.method) {
            findings.push(finding(key, 'nav-vs-spec', 'breaking', `Portal nav shows ${nav.method} but the OpenAPI spec documents ${spec.method} ${spec.path}`,
                [`Nav label: "${nav.label}"`], { operation: spec }));
        }
    }
    for (const [key, spec] of specByKey) {
        if (!navKeys.has(key)) {
            findings.push(finding(key, 'nav-vs-spec', 'change', `Operation in OpenAPI spec is not reachable from the portal nav: ${operationLabel(spec)}`, [], { operation: spec }));
        }
    }
    return findings;
}

export function diffSdks(baselineSdk = {}, currentSdk, currentDocs) {
    const findings = [];
    const operationsByKey = new Map();
    for (const snapshot of Object.values(currentDocs)) {
        for (const operation of Object.values(snapshot.operations)) operationsByKey.set(operation.key, operation);
    }

    for (const [sdkId, state] of Object.entries(currentSdk)) {
        const label = `${state.language} SDK (${state.packageName})`;
        for (const error of state.errors) {
            findings.push(finding(`sdk:${sdkId}`, 'monitor-error', 'change', `Could not fully check the ${label}`, [error]));
        }
        if (state.pinnedVersion && state.latestVersion && compareVersions(state.latestVersion, state.pinnedVersion) > 0) {
            findings.push(finding(`sdk:${sdkId}`, 'sdk-release', 'change', `${label} ${state.latestVersion} released; validator still verifies ${state.pinnedVersion}`,
                ['Bump the pinned version (Dependabot opens a PR for this) so the nightly run verifies the release against the current docs and sandbox.']));
        }

        const before = baselineSdk[sdkId]?.coverage || {};
        for (const [key, coverage] of Object.entries(state.coverage || {})) {
            const operation = operationsByKey.get(key);
            if (!operation) continue;
            const was = before[key];
            const details = [];
            if (!coverage.endpointReferenced && (!was || was.endpointReferenced)) {
                details.push(`No reference to the documented path \`${operation.path}\` was found in the SDK sources`);
            }
            const newMissing = coverage.missingFields.filter(field => !was || !was.missingFields.includes(field));
            if (newMissing.length > 0) {
                details.push(`Documented request field(s) not referenced by the SDK: ${truncateList(newMissing).join(', ')}`);
            }
            if (details.length > 0) {
                findings.push(finding(key, 'docs-vs-sdk', 'change', `${label} ${state.pinnedVersion || ''} has new gaps vs docs for ${operationLabel(operation)}`.replace(/\s+/g, ' '),
                    details, { operation, sdk: sdkId }));
            }
        }
    }
    return findings;
}

export function liveTestFindings(liveResults) {
    const findings = [];
    for (const live of liveResults) {
        const details = [];
        const blocked = [];
        const undocumented = new Set();
        if (live.error) details.push(`Live test could not run: ${live.error}`);
        for (const [exampleName, example] of Object.entries(live.testResults?.exampleTests || {})) {
            for (const [code, result] of Object.entries(example.statusCodeTests || {})) {
                if (result.blockedByPermissions) blocked.push(`${exampleName} / ${code}`);
                (result.undocumentedResponseFields || []).forEach(field => undocumented.add(`${result.actualCode}: ${field}`));
                if (result.skipped || result.matched) continue;
                details.push(`[${exampleName}] ${result.scenario}: expected ${result.expectedCode}, got ${result.actualCode ?? 'no response'}` +
                    (result.contentValidationNote ? ` — ${result.contentValidationNote}` : '') +
                    (result.error ? ` — ${result.error}` : ''));
            }
        }
        if (details.length > 0) {
            findings.push(finding(live.key, 'docs-vs-api', 'breaking', `Live sandbox API does not match the docs for ${live.method} ${live.path}`, truncateList(details)));
        }
        if (undocumented.size > 0) {
            findings.push(finding(live.key, 'docs-vs-api', 'change', `Live sandbox API returns undocumented response fields for ${live.method} ${live.path}`,
                truncateList([...undocumented].sort().map(item => `\`${item}\``))));
        }
        if (blocked.length > 0) {
            live.blockedByPermissions = blocked;
        }
    }
    return findings;
}

const SDK_ID_BY_LANGUAGE = { 'Node.js': 'node', PHP: 'php', Java: 'java' };

export function sdkVerificationFindings(verifications) {
    return verifications
        .filter(verification => !verification.verified)
        .map(verification => finding(`sdk:${SDK_ID_BY_LANGUAGE[verification.language] || verification.language.toLowerCase()}`,
            'sdk-verification', 'breaking', `${verification.language} SDK (${verification.sdk}) failed to authenticate against the sandbox`,
            [verification.error || verification.message || 'Unknown error']));
}

// `ignore` entries: { id } or { key, category } (+ a human `reason`).
export function applyIgnores(findings, ignore = []) {
    const kept = [];
    const ignored = [];
    for (const item of findings) {
        const rule = ignore.find(entry => (entry.id && entry.id === item.id)
            || (!entry.id && entry.key === item.key && (!entry.category || entry.category === item.category)));
        if (rule) ignored.push({ ...item, ignoredReason: rule.reason || 'ignored by monitor.config.json' });
        else kept.push(item);
    }
    return { kept, ignored };
}

export function groupFindingsByKey(findings) {
    const groups = new Map();
    for (const item of findings) {
        if (!groups.has(item.key)) groups.set(item.key, []);
        groups.get(item.key).push(item);
    }
    return groups;
}
