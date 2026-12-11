import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDocsSnapshot, listOperations, operationToExtractedData } from '../lib/spec.js';
import { diffDocs, diffNavVsSpec, diffSdks, applyIgnores } from '../lib/drift.js';
import { parsePortalApiUrl } from '../lib/portal.js';
import { parseCurlSnippet } from '../lib/pipeline.js';
import { selectLiveTestOperations } from '../monitor.js';
import { planIssueSync, issueBody } from '../scripts/sync-drift-issues.mjs';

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
