import test from 'node:test';
import assert from 'node:assert/strict';
import { complete, credentialStatus, normalizeValidateArgs, renderReport, resolveCommand, tokenize } from '../lib/shell.js';

test('tokenize keeps quoted arguments together', () => {
    assert.deepEqual(tokenize(`/validate --url "https://x.test/a b" --out 'r 1.json'`),
        ['/validate', '--url', 'https://x.test/a b', '--out', 'r 1.json']);
    assert.deepEqual(tokenize('/report ""'), ['/report', '']);
    assert.throws(() => tokenize('/validate --url "open'), /Unterminated/);
});

test('resolveCommand accepts slashes, unique prefixes, aliases, and pasted invocations', () => {
    assert.equal(resolveCommand(['/doc']).command.name, 'doctor');
    assert.equal(resolveCommand(['quit']).command.name, 'exit');
    assert.equal(resolveCommand(['/report']).command.name, 'report');
    const pasted = resolveCommand(['node', 'shell.js', 'validate', '--extract-only']);
    assert.equal(pasted.command.name, 'validate');
    assert.deepEqual(pasted.args, ['--extract-only']);
    assert.match(resolveCommand(['/rep']).error, /ambiguous/);
    assert.match(resolveCommand(['/nope']).error, /Unknown command/);
});

test('complete suggests commands, unused flags, and comma-separated page slugs', () => {
    assert.deepEqual(complete('/mo')[0], ['/monitor']);
    const [flags] = complete('/monitor --skip-live --sk');
    assert.deepEqual(flags, ['--skip-sdk']);
    const [slugs, fragment] = complete('/monitor --only links,acc');
    assert.equal(fragment, 'links,acc');
    assert.ok(slugs.includes('links,accounts'));
});

test('normalizeValidateArgs treats a bare docs URL as --url', () => {
    assert.deepEqual(normalizeValidateArgs(['https://developer.globalpayments.com/api/accounts', '--extract-only']),
        ['--url', 'https://developer.globalpayments.com/api/accounts', '--extract-only']);
    assert.deepEqual(normalizeValidateArgs(['--url', 'https://x.test/a']), ['--url', 'https://x.test/a']);
});

test('credentialStatus never exposes credential values', () => {
    const status = credentialStatus({ GP_API_APP_ID: 'real-app-id', GP_API_APP_KEY: 'real-key', GP_API_ENVIRONMENT: 'Production' });
    assert.deepEqual(status, { appId: true, appKey: true, environment: 'production', sandbox: false });
    assert.equal(credentialStatus({ GP_API_APP_ID: 'your_app_id_here' }).appId, false);
});

test('renderReport summarizes validation failures', () => {
    const text = renderReport({
        tool: 'gp-api-validator', timestamp: 't', summary: { total: 1, passed: 0, failed: 1, errored: 0 },
        results: [{ name: 'Create a link', status: 'failed', durationMs: 1200, failures: ['expected 400, got 200'] }]
    }, 'results/report.json');
    assert.match(text, /Create a link/);
    assert.match(text, /expected 400, got 200/);
});
