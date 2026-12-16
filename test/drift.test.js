import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildDocsSnapshot, listOperations, operationToExtractedData } from '../lib/spec.js';
import { diffDocs, diffNavVsSpec, diffSdks, applyIgnores } from '../lib/drift.js';
import { parsePortalApiUrl } from '../lib/portal.js';
import { allLiveScenariosSkipped, collectSkippedScenarios, parseCurlSnippet, resolveSandboxAccountPath } from '../lib/pipeline.js';
import { selectLiveTestOperations } from '../monitor.js';
import { planIssueSync, issueBody } from '../scripts/sync-drift-issues.mjs';
import { draftHandoffs } from '../scripts/draft-drift-handoffs.mjs';
import { lifecycleToLiveResult, runSandboxTransactionLifecycle } from '../lib/transaction-lifecycle.js';

function sampleSpec() {
    return {
        openapi: '3.0.3',
        info: { title: 'Links', version: '1' },
        servers: [{ url: 'https://apis.sandbox.globalpay.com/ucp' }],
        paths: {
            '/links': {
                post: {
                    operationId: 'post-links',
                    summary: 'Create a link',
                    parameters: [{ in: 'header', name: 'X-GP-Version', required: true, schema: { type: 'string' } }],
                    requestBody: {
                        required: true,
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    required: ['amount'],
                                    properties: { amount: { type: 'string' }, order: { type: 'object', properties: { reference: { type: 'string' } } } }
                                },
                                examples: { basic: { value: { amount: '100' } } }
                            }
                        }
                    },
                    responses: {
                        200: { description: 'OK', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } },
                        400: {
                            description: 'Bad request',
                            content: { 'application/json': { schema: { type: 'object', properties: { error_code: { type: 'string', enum: ['MANDATORY_DATA_MISSING'] } } } } }
                        }
                    }
                },
                get: { operationId: 'get-links', summary: 'List links', responses: { 200: { description: 'OK' } } }
            },
            '/links/{id}': {
                get: { operationId: 'get-link', parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'OK' } } }
            }
        }
    };
}

test('parsePortalApiUrl handles new and legacy deep links', () => {
    assert.deepEqual(parsePortalApiUrl('https://developer.globalpayments.com/api/links#post-links'), { slug: 'links', operationId: 'post-links' });
    assert.equal(parsePortalApiUrl('https://developer.globalpayments.com/api/links#/Links/post-links').operationId, 'post-links');
    assert.equal(parsePortalApiUrl('https://developer.globalpayments.com/docs/payments'), null);
});

test('parseCurlSnippet supports -X/-H/-d', () => {
    const parsed = parseCurlSnippet(`curl -X POST "https://apis.sandbox.globalpay.com/ucp/links" -H "Content-Type: application/json" -d '{"amount":"100"}'`);
    assert.equal(parsed.method, 'POST');
    assert.equal(parsed.url, 'https://apis.sandbox.globalpay.com/ucp/links');
    assert.equal(parsed.headers['Content-Type'], 'application/json');
    assert.deepEqual(typeof parsed.body === 'string' ? JSON.parse(parsed.body) : parsed.body, { amount: '100' });
});

test('operationToExtractedData builds requests, status codes and error codes from the spec', () => {
    const spec = sampleSpec();
    const op = listOperations(spec, 'links').find(o => o.operationId === 'post-links');
    const data = operationToExtractedData(spec, op, 'https://developer.globalpayments.com/api/links#post-links');
    assert.equal(data.source, 'openapi');
    assert.equal(data.requestExamples.basic.method, 'POST');
    assert.equal(data.requestExamples.basic.url, 'https://apis.sandbox.globalpay.com/ucp/links');
    assert.deepEqual(data.documentedStatusCodes.map(String).sort(), ['200', '400']);
    assert.deepEqual(data.documentedErrorCodesByStatus['400'], ['MANDATORY_DATA_MISSING']);
});

test('operationToExtractedData records query and path parameter metadata', () => {
    const op = listOperations(sampleSpec(), 'links').find(o => o.operationId === 'get-link');
    const data = operationToExtractedData(sampleSpec(), op, 'https://developer.globalpayments.com/api/links#get-link');
    assert.deepEqual(data.pathParameters, { id: null });
    assert.deepEqual(data.queryParameters, []);
});

test('sandbox account detail fixtures replace portal sample IDs and report unavailable FMA fixtures', () => {
    const account = resolveSandboxAccountPath({
        path: '/accounts/{id}',
        url: 'https://apis.sandbox.globalpay.com/ucp/accounts/portal-example-id'
    }, { accounts: [{ id: 'TRA_sandbox-account' }] });
    assert.equal(account.url, 'https://apis.sandbox.globalpay.com/ucp/accounts/TRA_sandbox-account');

    const fma = resolveSandboxAccountPath({
        path: '/merchants/{MER_id}/accounts/{FMA_id}',
        url: 'https://apis.sandbox.globalpay.com/ucp/merchants/MER_example/accounts/FMA_example'
    }, { merchant_id: 'MER_sandbox-merchant', accounts: [{ id: 'TRA_sandbox-account' }] });
    assert.match(fma.skipReason, /no FMA account ID/);
});

test('collectSkippedScenarios groups skipped status probes with their reasons', () => {
    const skipped = collectSkippedScenarios({
        exampleTests: {
            default: {
                statusCodeTests: {
                    400: { skipped: true, skipReason: 'No safe invalid query probe.' },
                    401: { skipped: true, skipReason: 'No safe invalid query probe.' },
                    200: { matched: true }
                }
            }
        }
    });
    assert.deepEqual(skipped, [{
        example: 'default',
        reason: 'No safe invalid query probe.',
        statuses: ['400', '401']
    }]);
});

test('allLiveScenariosSkipped distinguishes skipped operations from tested ones', () => {
    assert.equal(allLiveScenariosSkipped({ exampleTests: { default: { statusCodeTests: {
        200: { skipped: true }
    } } } }), true);
    assert.equal(allLiveScenariosSkipped({ exampleTests: { default: { statusCodeTests: {
        200: { matched: true },
        400: { skipped: true }
    } } } }), false);
});

test('diffDocs reports changed request fields and removed statuses, ignores unchanged ops', () => {
    const baseline = { links: buildDocsSnapshot(sampleSpec(), 'links') };
    const mutated = sampleSpec();
    mutated.paths['/links'].post.requestBody.content['application/json'].schema.properties.currency = { type: 'string' };
    delete mutated.paths['/links'].post.responses[400];
    const findings = diffDocs(baseline, { links: buildDocsSnapshot(mutated, 'links') });

    assert.equal(findings.length, 1);
    assert.equal(findings[0].key, 'links#post-links');
    assert.equal(findings[0].severity, 'breaking');
    assert.ok(findings[0].details.some(d => d.includes('currency')));
    assert.ok(findings[0].details.some(d => d.includes('400 no longer documented')));
    assert.deepEqual(diffDocs(baseline, { links: buildDocsSnapshot(sampleSpec(), 'links') }), []);
});

test('diffDocs only reports removed pages on full runs', () => {
    const baseline = { links: buildDocsSnapshot(sampleSpec(), 'links') };
    assert.equal(diffDocs(baseline, {}, { fullRun: false }).length, 0);
    assert.equal(diffDocs(baseline, {}, { fullRun: true })[0].key, 'api:links');
});

test('diffNavVsSpec flags method mismatches and unreachable operations', () => {
    const current = { links: buildDocsSnapshot(sampleSpec(), 'links') };
    const nav = [
        { slug: 'links', operationId: 'post-links', method: 'GET', label: 'Create a link' },
        { slug: 'links', operationId: 'get-links', method: 'GET', label: 'List links' }
    ];
    const findings = diffNavVsSpec(nav, current);
    assert.deepEqual(findings.map(f => f.key).sort(), ['links#get-link', 'links#post-links']);
});

test('diffSdks only reports coverage gaps that are new since the baseline', () => {
    const docs = { links: buildDocsSnapshot(sampleSpec(), 'links') };
    const sdk = (coverage, latestVersion = '1.0.0') => ({ node: { language: 'Node.js', packageName: 'pkg', pinnedVersion: '1.0.0', latestVersion, errors: [], coverage } });
    const before = sdk({ 'links#post-links': { endpointReferenced: true, missingFields: ['order.reference'] } }).node;

    assert.deepEqual(diffSdks({ node: before }, sdk({ 'links#post-links': { endpointReferenced: true, missingFields: ['order.reference'] } }), docs), []);
    const findings = diffSdks({ node: before }, sdk({ 'links#post-links': { endpointReferenced: true, missingFields: ['order.reference', 'amount'] } }, '1.1.0'), docs);
    assert.deepEqual(findings.map(f => f.category).sort(), ['docs-vs-sdk', 'sdk-release']);
    assert.ok(findings.find(f => f.category === 'docs-vs-sdk').details[0].includes('amount'));
});

test('applyIgnores matches by id or key/category', () => {
    const findings = [{ id: 'a', key: 'k1', category: 'docs-change' }, { id: 'b', key: 'k2', category: 'docs-vs-api' }];
    const { kept, ignored } = applyIgnores(findings, [{ key: 'k2', category: 'docs-vs-api', reason: 'known' }]);
    assert.deepEqual(kept.map(f => f.id), ['a']);
    assert.equal(ignored[0].ignoredReason, 'known');
});

test('selectLiveTestOperations picks safe GETs plus explicit includes', () => {
    const ops = listOperations(sampleSpec(), 'links');
    assert.deepEqual(selectLiveTestOperations(ops, {}).map(o => o.key), ['links#get-links']);
    assert.deepEqual(selectLiveTestOperations(ops, { include: ['links#post-links'], exclude: ['links#get-links'] }).map(o => o.key), ['links#post-links']);
});

test('planIssueSync creates, updates, keeps and closes issues per key', () => {
    const f = (id, key) => ({ id, key, category: 'docs-change', severity: 'change', title: id, details: [] });
    const issue = (number, key, findings) => ({ number, body: issueBody(key, findings) });
    const report = {
        coveredKeys: ['a', 'b', 'c', 'd'],
        categoryCoverage: {
            a: ['docs-change'],
            b: ['docs-change'],
            c: ['docs-change'],
            d: ['docs-change']
        },
        findings: [f('1', 'a'), f('2', 'b'), f('3', 'c')]
    };
    const open = [issue(10, 'b', [f('old', 'b')]), issue(11, 'c', [f('3', 'c')]), issue(12, 'd', [f('4', 'd')]), issue(13, 'e', [f('5', 'e')])];
    const actions = Object.fromEntries(planIssueSync(report, open).map(a => [a.key, a.type]));
    // `e` was not checked by this run, so its issue is left alone.
    assert.deepEqual(actions, { a: 'create', b: 'update', c: 'unchanged', d: 'close' });
});

test('planIssueSync preserves issue categories that a partial run did not check', () => {
    const apiFinding = { id: 'api', key: 'links#post-links', category: 'docs-vs-api', severity: 'breaking', title: 'API mismatch', details: [] };
    const docsFinding = { id: 'docs', key: 'links#post-links', category: 'docs-change', severity: 'change', title: 'Docs changed', details: [] };
    const existing = { number: 12, body: issueBody('links#post-links', [apiFinding]) };
    const report = {
        coveredKeys: ['links#post-links'],
        categoryCoverage: { 'links#post-links': ['docs-change'] },
        findings: [docsFinding]
    };

    assert.deepEqual(planIssueSync(report, [existing]).map(action => action.type), ['unchanged']);
});

test('planIssueSync does not close an issue when its category was not checked', () => {
    const finding = { id: 'api', key: 'links#post-links', category: 'docs-vs-api', severity: 'breaking', title: 'API mismatch', details: [] };
    const existing = { number: 12, body: issueBody('links#post-links', [finding]) };
    const report = {
        coveredKeys: ['links#post-links'],
        categoryCoverage: { 'links#post-links': ['docs-change'] },
        findings: []
    };

    assert.deepEqual(planIssueSync(report, [existing]), []);
});

test('draft handoffs preserve evidence and select SDK-specific routing without posting', () => {
    const report = {
        timestamp: '2026-01-01T00:00:00Z',
        fullRun: false,
        findings: [{
            id: 'abc', key: 'links#post-links', category: 'docs-vs-sdk', sdk: 'node',
            title: 'SDK gap', details: ['Missing field: amount'], docsUrl: 'https://example.com/docs'
        }]
    };
    const routes = {
        'docs-vs-sdk': { owner: 'General', repository: 'org/general' },
        'docs-vs-sdk:node': { owner: 'Node team', repository: 'org/node-sdk' }
    };
    const draft = draftHandoffs(report, routes, { repository: 'owner/validator', runUrl: 'https://example.com/run' });
    assert.match(draft, /Proposed owner: Node team/);
    assert.match(draft, /Proposed repository: org\/node-sdk/);
    assert.match(draft, /Missing field: amount/);
    assert.match(draft, /Run scope: partial/);
    assert.match(draft, /validator\/issues\?q=/);
    assert.match(draft, /no patch or PR has been created/);
    const fallback = draftHandoffs(report, { ...routes, 'docs-vs-sdk:node': { owner: null, repository: null } });
    assert.match(fallback, /Proposed owner: General/);
    assert.match(fallback, /Proposed repository: org\/general/);
});

test('draft handoffs explicitly represent unresolved routes and empty reports', () => {
    const finding = { id: 'id', key: 'portal', category: 'monitor-error', title: 'Monitor error', details: [] };
    assert.match(draftHandoffs({ findings: [finding] }, {}), /Proposed owner: TBD/);
    assert.match(draftHandoffs({ findings: [finding] }, {}), /Proposed repository: TBD/);
    assert.match(draftHandoffs({ findings: [] }, {}), /No findings in this report/);
    assert.throws(() => draftHandoffs({}, {}), /findings array/);
});

test('handoff CLI writes a draft from a monitor report', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'drift-handoffs-'));
    const report = path.join(dir, 'report.json');
    const output = path.join(dir, 'handoffs.md');
    try {
        await fs.writeFile(report, JSON.stringify({
            findings: [{ id: 'id', key: 'portal', category: 'monitor-error', title: 'Portal unavailable', details: ['Request failed'] }]
        }));
        await promisify(execFile)(process.execPath, ['scripts/draft-drift-handoffs.mjs', report, output]);
        const draft = await fs.readFile(output, 'utf8');
        assert.match(draft, /Portal unavailable/);
        assert.match(draft, /Request failed/);
    } finally {
        await fs.rm(report, { force: true });
        await fs.rm(output, { force: true });
        await fs.rmdir(dir);
    }
});

test('sandbox transaction lifecycle creates, retrieves, and refunds the generated sale', async () => {
    const calls = [];
    const responses = [
        { status: 200, body: { id: 'TRN_sale', type: 'SALE', status: 'CAPTURED' } },
        { status: 200, body: { id: 'TRN_sale', type: 'SALE', status: 'CAPTURED' } },
        { status: 200, body: { id: 'TRN_refund', type: 'REFUND', status: 'CAPTURED' } }
    ];
    const lifecycle = await runSandboxTransactionLifecycle({
        saleExample: {
            method: 'POST',
            url: 'https://apis.sandbox.globalpay.com/ucp/transactions',
            headers: { 'X-GP-Version': '2021-03-22', 'Content-type': 'application/json' },
            body: {
                account_name: 'Transaction_Processing',
                type: 'SALE',
                channel: 'CNP',
                capture_mode: 'LATER',
                amount: '1999',
                currency: 'CHF',
                reference: 'fixed-doc-reference',
                country: 'BG',
                payment_method: {
                    entry_mode: 'MOTO',
                    authentication: { id: 'AUT_doc-example' },
                    card: { number: '4111111111111111', expiry_month: '05', expiry_year: '30', cvv: '123' }
                }
            }
        },
        tokenData: { token: 'sandbox-token', app_id: 'sandbox-app', scope: { accounts: [{ name: 'Sandbox_Account' }] } },
        fetchImpl: async (url, options) => {
            calls.push({ url: String(url), ...options, headers: { ...options.headers } });
            const result = responses.shift();
            return { status: result.status, ok: result.status >= 200 && result.status < 300, text: async () => JSON.stringify(result.body) };
        }
    });

    assert.deepEqual(calls.map(call => call.method), ['POST', 'GET', 'POST']);
    assert.equal(JSON.parse(calls[0].body).amount, '100');
    assert.equal(JSON.parse(calls[0].body).capture_mode, 'AUTO');
    assert.equal(JSON.parse(calls[0].body).account_name, 'Sandbox_Account');
    assert.notEqual(JSON.parse(calls[0].body).reference, 'fixed-doc-reference');
    assert.equal('authentication' in JSON.parse(calls[0].body).payment_method, false);
    assert.equal(calls[0].url, 'https://apis.sandbox.globalpay.com/ucp/transactions');
    assert.equal(calls[1].url, 'https://apis.sandbox.globalpay.com/ucp/transactions/TRN_sale');
    assert.equal(calls[2].url, 'https://apis.sandbox.globalpay.com/ucp/transactions/TRN_sale/refund');
    assert.equal(JSON.parse(calls[2].body).amount, '100');
    assert.notEqual(calls[0].headers['X-GP-Idempotency'], calls[2].headers['X-GP-Idempotency']);
    assert.equal(Object.keys(calls[0].headers).filter(name => name.toLowerCase() === 'content-type').length, 1);
    assert.deepEqual(lifecycle.steps.map(step => step.matched), [true, true, true]);
    assert.equal(JSON.stringify(lifecycle).includes('4111111111111111'), false);
    assert.equal(lifecycleToLiveResult(lifecycle).key, 'transactions#createSaleOrRefundTransaction');
});

test('sandbox transaction lifecycle still attempts the refund if retrieval fails', async () => {
    const methods = [];
    const responses = [
        { status: 200, body: { id: 'TRN_sale', type: 'SALE', status: 'CAPTURED' } },
        { status: 503, body: { error_code: 'SYSTEM_ERROR_DOWNSTREAM' } },
        { status: 200, body: { id: 'TRN_refund', type: 'REFUND' } }
    ];
    const lifecycle = await runSandboxTransactionLifecycle({
        saleExample: {
            method: 'POST',
            url: 'https://apis.sandbox.globalpay.com/ucp/transactions',
            body: { amount: '1999', currency: 'USD', account_name: 'Test', payment_method: { card: { number: '4111111111111111' } } }
        },
        tokenData: { token: 'sandbox-token', app_id: 'sandbox-app' },
        fetchImpl: async (_url, options) => {
            methods.push(options.method);
            const response = responses.shift();
            return { ...response, ok: response.status >= 200 && response.status < 300, text: async () => JSON.stringify(response.body) };
        }
    });

    assert.deepEqual(methods, ['POST', 'GET', 'POST']);
    assert.equal(lifecycle.steps[1].matched, false);
    assert.equal(lifecycle.steps[2].matched, true);
});

test('sandbox transaction lifecycle looks up an uncertain sale by reference before refunding it', async () => {
    const calls = [];
    const lifecycle = await runSandboxTransactionLifecycle({
        saleExample: {
            method: 'POST',
            url: 'https://apis.sandbox.globalpay.com/ucp/transactions',
            body: { amount: '1999', currency: 'USD', account_name: 'Test', payment_method: { card: { number: '4111111111111111' } } }
        },
        tokenData: { token: 'sandbox-token', app_id: 'sandbox-app' },
        fetchImpl: async (url, options) => {
            calls.push({ url: String(url), method: options.method, body: options.body });
            if (calls.length === 1) throw new Error('connection closed after request submission');
            if (calls.length === 2) {
                const reference = new URL(String(url)).searchParams.get('reference');
                const body = { transactions: [{ id: 'TRN_recovered', type: 'SALE', reference }] };
                return { status: 200, ok: true, text: async () => JSON.stringify(body) };
            }
            if (calls.length === 3) {
                const body = { id: 'TRN_recovered', type: 'SALE', status: 'CAPTURED' };
                return { status: 200, ok: true, text: async () => JSON.stringify(body) };
            }
            const body = { id: 'TRN_refund', type: 'REFUND' };
            return { status: 200, ok: true, text: async () => JSON.stringify(body) };
        }
    });

    assert.deepEqual(calls.map(call => call.method), ['POST', 'GET', 'GET', 'POST']);
    assert.match(calls[1].url, /\/transactions\?reference=gpv-monitor-/);
    assert.equal(calls[2].url, 'https://apis.sandbox.globalpay.com/ucp/transactions/TRN_recovered');
    assert.equal(calls[3].url, 'https://apis.sandbox.globalpay.com/ucp/transactions/TRN_recovered/refund');
    assert.deepEqual(lifecycle.steps.map(step => step.name), ['sale', 'lookup', 'retrieve', 'refund']);
    assert.equal(lifecycle.steps[1].matched, true);
    assert.equal(lifecycle.steps[3].matched, true);
});

test('sandbox transaction lifecycle stops when the sale is blocked by sandbox permissions', async () => {
    let requestCount = 0;
    const lifecycle = await runSandboxTransactionLifecycle({
        saleExample: {
            method: 'POST',
            url: 'https://apis.sandbox.globalpay.com/ucp/transactions',
            body: { amount: '1999', currency: 'USD', account_name: 'Test', payment_method: { card: { number: '4111111111111111' } } }
        },
        tokenData: { token: 'sandbox-token', app_id: 'sandbox-app' },
        fetchImpl: async () => {
            requestCount++;
            const body = { error_code: 'ACTION_NOT_AUTHORIZED', detailed_error_code: 40212 };
            return { status: 403, ok: false, text: async () => JSON.stringify(body) };
        }
    });

    assert.equal(requestCount, 1);
    assert.equal(lifecycle.blockedByPermissions, true);
    assert.equal(lifecycle.steps[0].skipped, true);
    assert.equal(lifecycle.steps[1].skipped, true);
    assert.equal(lifecycle.steps[2].skipped, true);
});

test('sandbox transaction lifecycle rejects non-sandbox transaction URLs', async () => {
    await assert.rejects(runSandboxTransactionLifecycle({
        saleExample: {
            method: 'POST',
            url: 'https://apis.globalpay.com/ucp/transactions',
            body: { payment_method: { card: { number: '4111111111111111' } } }
        },
        tokenData: { token: 'sandbox-token', app_id: 'sandbox-app' },
        fetchImpl: async () => assert.fail('Non-sandbox requests must never be sent')
    }), /restricted to the documented sandbox transactions endpoint/);
});
