import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { LineEditor } from '../lib/line-editor.js';
import { complete, credentialStatus, normalizeValidateArgs, renderReport, renderWelcome, resolveCommand, suggest, tokenize } from '../lib/shell.js';

test('suggest returns described commands, shortest prefix match first', () => {
    const result = suggest('/re');
    assert.deepEqual(result.items.map(item => item.value), ['/report', '/reports']);
    assert.equal(result.start, 0);
    assert.match(result.items[0].description, /report/i);
    const flags = suggest('/monitor --sk');
    assert.deepEqual(flags.items.map(item => item.value).sort(), ['--skip-live', '--skip-sdk']);
    assert.ok(flags.items.every(item => item.description));
    assert.match(suggest('/validate --timeout-ms ').title, /<ms>/);
});

test('suggest offers portal API page URLs for /validate', () => {
    const items = suggest('/validate ').items;
    assert.ok(items.some(item => item.value === 'https://developer.globalpayments.com/api/accounts'));
    assert.ok(items.some(item => item.kind === 'flag'));
    const byName = suggest('/validate accounts').items.map(item => item.value);
    assert.ok(byName.includes('https://developer.globalpayments.com/api/accounts'));
});

test('welcome screen shows status and starters without the app ID', () => {
    const text = renderWelcome({ appId: true, appKey: true, environment: 'sandbox', sandbox: true }, { columns: 40, rows: 40 });
    assert.match(text, /SANDBOX/);
    assert.match(text, /app credentials configured/);
    assert.match(text, /\/validate/);
    assert.doesNotMatch(text, /____/, 'wordmark is hidden on narrow terminals');
    assert.match(renderWelcome({}, { columns: 120, rows: 40 }), /____/);
});

function fakeEditor(history = []) {
    const input = new EventEmitter();
    Object.assign(input, { isTTY: false, resume() {}, pause() {} });
    const output = new EventEmitter();
    output.columns = 100;
    output.text = '';
    output.write = chunk => { output.text += chunk; };
    const plain = text => String(text);
    const editor = new LineEditor({
        input, output, suggest, synchronous: true, prompt: () => '> ', history: () => history,
        style: { color: true, dim: plain, accent: plain, selected: plain }
    });
    const press = (str, key = {}) => input.emit('keypress', str, { name: str, ...key });
    const type = text => [...text].forEach(ch => press(ch));
    return { editor, output, press, type };
}

test('line editor shows a live palette and runs the picked command on Enter', async () => {
    const { editor, output, press, type } = fakeEditor();
    const pending = editor.read();
    type('/doc');
    assert.match(output.text, /❯ \/doctor/);
    assert.match(output.text, /↑↓ select · tab complete · ↵ run · esc close/);
    press(undefined, { name: 'return' });
    assert.deepEqual(await pending, { type: 'line', line: '/doctor' });
});

test('line editor arrows select, Tab accepts, Esc closes the palette', async () => {
    const { editor, output, press, type } = fakeEditor();
    const pending = editor.read();
    type('/re');
    press(undefined, { name: 'escape' });
    assert.equal(editor.palette, null);
    type('p');
    press(undefined, { name: 'down' });
    press(undefined, { name: 'tab' });
    assert.equal(editor.line, '/reports ');
    output.text = '';
    press(undefined, { name: 'return' });
    assert.deepEqual(await pending, { type: 'line', line: '/reports' });
});

test('line editor splits Esc glued to the next key', async () => {
    const { editor, press, type } = fakeEditor();
    const pending = editor.read();
    type('/monitor --sk');
    press(undefined, { name: undefined, meta: true, sequence: '\x1b\x15' });
    assert.equal(editor.line, '');
    press(undefined, { name: 'return' });
    assert.deepEqual(await pending, { type: 'line', line: '' });
});

test('line editor walks prefix-filtered history and exits on Ctrl+D', async () => {
    const { editor, press, type } = fakeEditor(['/monitor --skip-live', 'echo', '/monitor --only links']);
    let pending = editor.read();
    type('/mon');
    press(undefined, { name: 'escape' });
    press(undefined, { name: 'up' });
    assert.equal(editor.line, '/monitor --only links');
    press(undefined, { name: 'up' });
    assert.equal(editor.line, '/monitor --skip-live');
    press(undefined, { name: 'return' });
    assert.equal((await pending).line, '/monitor --skip-live');
    pending = editor.read();
    press(undefined, { name: 'd', ctrl: true });
    assert.deepEqual(await pending, { type: 'exit' });
});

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

test('renderReport distinguishes skipped operations and shows their reasons', () => {
    const text = renderReport({
        tool: 'gp-api-validator',
        timestamp: 't',
        summary: { total: 2, passed: 1, skipped: 1, failed: 0, errored: 0 },
        results: [
            { name: 'List accounts', status: 'passed', durationMs: 1200, failures: [] },
            {
                name: 'Edit account',
                status: 'skipped',
                durationMs: 100,
                failures: [],
                skippedScenarios: [{
                    example: 'default',
                    statuses: ['200', '400'],
                    reason: 'Requires a disposable sandbox account.'
                }]
            }
        ]
    }, 'results/report.json');
    assert.match(text, /1 passed\s+1 skipped\s+0 failed\s+0 errored/);
    assert.match(text, /Edit account.*skipped/);
    assert.match(text, /200, 400.*Requires a disposable sandbox account/);
});
