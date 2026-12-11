// Building blocks for the interactive terminal shell (shell.js): the command
// catalog, argument tokenizing, command resolution, completion, and rendering.
// Kept free of terminal I/O so it can be unit tested.

import { promises as fs, existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const useColor = () => !process.env.NO_COLOR && (process.env.FORCE_COLOR || process.stdout.isTTY);
const paint = code => text => (useColor() ? `\x1b[${code}m${text}\x1b[0m` : String(text));
export const c = {
    bold: paint('1'), dim: paint('2'), red: paint('31'), green: paint('32'), yellow: paint('33'),
    blue: paint('34'), cyan: paint('36'), inverse: paint('7'),
    badge: (text, color) => paint(color === 'green' ? '30;42' : color === 'yellow' ? '30;43' : '97;41')(` ${text} `)
};
const stripAnsi = text => String(text).replace(/\x1b\[[0-9;]*m/g, '');
const pad = (text, width) => `${text}${' '.repeat(Math.max(0, width - stripAnsi(text).length))}`;

export const BANNER = String.raw`
   ____ ____       _    ____ ___  __     __    _ _     _       _
  / ___|  _ \     / \  |  _ \_ _| \ \   / /_ _| (_) __| | __ _| |_ ___  _ __
 | |  _| |_) |   / _ \ | |_) | |   \ \ / / _' | | |/ _' |/ _' | __/ _ \| '__|
 | |_| |  __/   / ___ \|  __/| |    \ V / (_| | | | (_| | (_| | || (_) | |
  \____|_|     /_/   \_\_|  |___|    \_/ \__,_|_|_|\__,_|\__,_|\__\___/|_|
`;

const EXIT_NOTES = {
    validate: {
        1: ['Documentation and sandbox behavior disagree for at least one endpoint.', '/report latest'],
        2: ['The validator could not run (configuration, credentials, network, or timeout).', '/doctor']
    },
    monitor: {
        1: ['Drift was found between the portal, sandbox API, and SDKs.', '/report latest'],
        2: ['The drift monitor could not run (portal unreachable, configuration, or credentials).', '/doctor']
    }
};
EXIT_NOTES.baseline = { 2: EXIT_NOTES.monitor[2] };

const baselineSlugs = () => {
    try {
        return readdirSync(path.join(ROOT, 'baseline', 'docs')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort();
    } catch {
        return [];
    }
};
const jsonFiles = dir => {
    try {
        return readdirSync(dir).filter(f => f.endsWith('.json')).map(f => path.relative(process.cwd(), path.join(dir, f)) || f);
    } catch {
        return [];
    }
};

const PORTAL = 'https://developer.globalpayments.com';
const readJsonSync = file => {
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
};
// Tracked endpoints first, then every API reference page in the baseline.
const docsUrls = () => {
    const endpoints = (readJsonSync(path.join(ROOT, 'endpoints.json')) || []).map(entry => (typeof entry === 'string' ? entry : entry.url));
    return [...new Set([...endpoints, ...baselineSlugs().map(slug => `${PORTAL}/api/${slug}`)])];
};
const describeDocsUrl = url => {
    const entry = (readJsonSync(path.join(ROOT, 'endpoints.json')) || []).find(item => item?.url === url);
    if (entry?.name) return entry.name;
    const slug = url.match(/\/api\/([^/#?]+)$/)?.[1];
    return slug ? `every operation on the ${slug} page` : '';
};

export const FLAG_INFO = {
    '--url': { value: '<docs-url>', description: 'validate one portal URL instead of endpoints.json' },
    '--urls-file': { value: '<path>', description: 'JSON list of URLs to validate' },
    '--extract-only': { description: 'only check the docs can be read; no sandbox calls' },
    '--out': { value: '<path>', description: 'where to write the JSON report' },
    '--junit': { value: '<path>', description: 'where to write the JUnit report' },
    '--no-junit': { description: 'skip the JUnit report' },
    '--timeout-ms': { value: '<ms>', description: 'per-URL timeout' },
    '--global-timeout-ms': { value: '<ms>', description: 'whole-run timeout' },
    '--report-only': { description: 'exit 0 even when problems are found' },
    '--quiet': { description: 'hide per-step logging' },
    '--help': { description: 'show the underlying script help' },
    '--only': { value: '<slug,slug>', description: 'only check these API pages' },
    '--skip-live': { description: 'skip sandbox API calls and SDK sign-in' },
    '--skip-sdk': { description: 'skip SDK release and coverage checks' },
    '--update-baseline': { description: 'accept the current state as the baseline' },
    '--baseline-dir': { value: '<path>', description: 'baseline directory' },
    '--config': { value: '<path>', description: 'monitor config file' },
    '--markdown': { value: '<path>', description: 'where to write the Markdown summary' },
    '--specs-dir': { value: '<path>', description: 'where to save downloaded OpenAPI files' },
    '--proposed-baseline-dir': { value: '<path>', description: 'write a proposed baseline here' },
    '--live-timeout-ms': { value: '<ms>', description: 'per-operation live test timeout' },
    '--verbose': { description: 'show live request logging' }
};

// `script` commands run the existing entrypoints as child processes, so a
// command behaves exactly the same in the shell, in scripts, and in CI.
export const COMMANDS = [
    {
        name: 'validate', group: 'Validate', script: 'cli.js',
        summary: 'Validate documented endpoints against the sandbox (endpoints.json by default)',
        usage: '/validate [<docs-url>|--url <docs-url>] [--extract-only] [--urls-file <path>] [--report-only]',
        flags: ['--url', '--urls-file', '--extract-only', '--out', '--junit', '--no-junit', '--timeout-ms',
            '--global-timeout-ms', '--report-only', '--quiet', '--help'],
        values: { '--urls-file': () => jsonFiles(process.cwd()), '--url': docsUrls },
        positional: docsUrls,
        describePositional: describeDocsUrl
    },
    {
        name: 'monitor', group: 'Drift', script: 'monitor.js',
        summary: 'Check portal docs, sandbox API, and SDKs for drift against the baseline',
        usage: '/monitor [--only <slug,slug>] [--skip-live] [--skip-sdk] [--report-only]',
        flags: ['--only', '--skip-live', '--skip-sdk', '--update-baseline', '--baseline-dir', '--config', '--out',
            '--junit', '--markdown', '--specs-dir', '--proposed-baseline-dir', '--live-timeout-ms', '--report-only',
            '--verbose', '--help'],
        values: { '--only': baselineSlugs, '--config': () => jsonFiles(process.cwd()) }
    },
    {
        name: 'baseline', group: 'Drift', script: 'monitor.js', presetArgs: ['--update-baseline', '--skip-live'],
        summary: 'Accept the current portal and SDK state as the new baseline (no sandbox calls)',
        usage: '/baseline [--only <slug,slug>] [--skip-sdk]',
        flags: ['--only', '--skip-sdk', '--baseline-dir', '--config'],
        values: { '--only': baselineSlugs }
    },
    { name: 'endpoints', group: 'Inspect', summary: 'List endpoints validated by /validate', usage: '/endpoints' },
    { name: 'pages', group: 'Inspect', summary: 'List API reference pages and operation counts in the baseline', usage: '/pages' },
    { name: 'reports', group: 'Inspect', summary: 'List saved reports in results/', usage: '/reports' },
    {
        name: 'report', group: 'Inspect', summary: 'Summarize a validation or drift report', usage: '/report [latest|<path>]',
        positional: () => ['latest', ...jsonFiles(path.join(process.cwd(), 'results'))]
    },
    { name: 'doctor', group: 'Setup', summary: 'Check credentials, browsers, config files, and SDK toolchains', usage: '/doctor' },
    { name: 'help', group: 'Shell', summary: 'Show commands, or details for one command', usage: '/help [command]', positional: () => COMMANDS.map(cmd => cmd.name) },
    { name: 'clear', group: 'Shell', summary: 'Clear the screen', usage: '/clear' },
    { name: 'exit', group: 'Shell', aliases: ['quit'], summary: 'Leave the shell', usage: '/exit' }
];

export function tokenize(line) {
    const tokens = [];
    let current = '';
    let quote = null;
    let hasToken = false;
    for (const ch of line) {
        if (quote) {
            if (ch === quote) quote = null;
            else current += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            hasToken = true;
        } else if (/\s/.test(ch)) {
            if (hasToken) tokens.push(current);
            current = '';
            hasToken = false;
        } else {
            current += ch;
            hasToken = true;
        }
    }
    if (quote) throw new Error(`Unterminated ${quote} quote`);
    if (hasToken) tokens.push(current);
    return tokens;
}

// Accepts "/doctor", "doctor", a unique prefix ("/doc"), or a pasted
// "gp-validator doctor" / "node shell.js doctor".
export function resolveCommand(tokens) {
    let rest = [...tokens];
    if (rest[0] === 'node' && /shell(\.js)?$/.test(rest[1] || '')) rest = rest.slice(2);
    else if (['gp-validator', 'npx'].includes(rest[0])) rest = rest.slice(rest[0] === 'npx' ? 2 : 1);
    if (rest.length === 0) return { command: null, args: [] };
    const name = rest[0].replace(/^\//, '').toLowerCase();
    const exact = COMMANDS.find(cmd => cmd.name === name || cmd.aliases?.includes(name));
    if (exact) return { command: exact, args: rest.slice(1) };
    const matches = name ? COMMANDS.filter(cmd => cmd.name.startsWith(name)) : [];
    if (matches.length === 1) return { command: matches[0], args: rest.slice(1) };
    const error = matches.length > 1
        ? `"/${name}" is ambiguous: ${matches.map(cmd => `/${cmd.name}`).join(', ')}`
        : `Unknown command "/${name}". Type /help to see commands.`;
    return { command: null, args: rest.slice(1), error };
}

// Prefix matches first (shortest name first, so "/report" beats "/reports"),
// then matches anywhere in the value, e.g. "links" finds a portal URL.
function rank(values, fragment, describe = () => '') {
    const typed = fragment.toLowerCase();
    const ordered = typed.replace(/^\//, '') !== '';
    const scored = [];
    for (const value of values) {
        const lower = value.toLowerCase();
        const score = lower.startsWith(typed) ? 2 : typed && lower.includes(typed) ? 1 : 0;
        if (score) scored.push({ value, score, description: describe(value) });
    }
    return scored.sort((a, b) => b.score - a.score || (ordered && b.score === 2 ? a.value.length - b.value.length : 0));
}

// Live suggestions for the line editor and Tab completion: which characters
// [start, end) the selected item replaces, and the candidates with descriptions.
export function suggest(line) {
    const endsWithSpace = line === '' || /\s$/.test(line);
    let tokens;
    try {
        tokens = tokenize(line);
    } catch {
        return null;
    }
    const fragment = endsWithSpace ? '' : tokens.at(-1) ?? '';
    const start = endsWithSpace ? line.length : line.length - fragment.length;
    const previous = tokens.slice(0, endsWithSpace ? tokens.length : -1);
    const set = (items, title) => ({ start, end: line.length, items, title });

    if (previous.length === 0) {
        const slash = fragment.startsWith('/') || fragment === '' ? '/' : '';
        const commands = new Map(COMMANDS.map(cmd => [`${slash}${cmd.name}`, cmd]));
        return set(rank([...commands.keys()], fragment, name => commands.get(name).summary)
            .map(item => ({ ...item, kind: 'command', suffix: ' ' })));
    }

    const { command } = resolveCommand(previous.slice(0, 1));
    if (!command) return null;
    const lastFlag = previous.length > 1 ? previous.at(-1) : null;
    const flagInfo = FLAG_INFO[lastFlag];
    if (command.values?.[lastFlag]) {
        const listPrefix = lastFlag === '--only' && fragment.includes(',') ? fragment.slice(0, fragment.lastIndexOf(',') + 1) : '';
        const current = fragment.slice(listPrefix.length);
        const items = rank(command.values[lastFlag](), current)
            .map(item => ({ ...item, value: `${listPrefix}${item.value}`, kind: 'value', suffix: lastFlag === '--only' ? '' : ' ' }));
        return set(items, flagInfo ? `${lastFlag} ${flagInfo.value}: ${flagInfo.description}` : undefined);
    }
    if (flagInfo?.value && (command.flags || []).includes(lastFlag)) {
        return set([], `${lastFlag} ${flagInfo.value}: ${flagInfo.description}`);
    }

    const flags = (command.flags || []).filter(flag => !previous.includes(flag));
    const flagItems = () => rank(flags, fragment, flag => FLAG_INFO[flag]?.description || '')
        .map(item => ({ ...item, label: FLAG_INFO[item.value]?.value ? `${item.value} ${FLAG_INFO[item.value].value}` : item.value, kind: 'flag', suffix: ' ' }));
    if (fragment.startsWith('-') || !command.positional) return set(flagItems());
    const positional = rank(command.positional(), fragment, value => command.describePositional?.(value) || '')
        .map(item => ({ ...item, label: item.value.startsWith(PORTAL) ? item.value.slice(PORTAL.length) : item.value, kind: 'value', suffix: ' ' }));
    const title = positional.some(item => item.value.startsWith(PORTAL)) ? `pages on ${PORTAL.replace('https://', '')}` : undefined;
    return set(fragment ? positional : [...positional, ...flagItems()], title);
}

// readline-style completer: [candidates, fragment being completed].
export function complete(line) {
    const result = suggest(line);
    if (!result) return [[], line];
    return [result.items.map(item => item.value), line.slice(result.start)];
}

// `/validate <docs-url>` is shorthand for `/validate --url <docs-url>`.
export function normalizeValidateArgs(args) {
    const flagsWithValues = new Set(Object.keys(FLAG_INFO).filter(flag => FLAG_INFO[flag].value));
    const result = [];
    for (let i = 0; i < args.length; i++) {
        if (flagsWithValues.has(args[i])) result.push(args[i], args[++i]);
        else if (/^https?:\/\//i.test(args[i])) result.push('--url', args[i]);
        else result.push(args[i]);
    }
    return result.filter(arg => arg !== undefined);
}

export function exitNote(commandName, code) {
    if (code === 0) return null;
    const [meaning, next] = EXIT_NOTES[commandName]?.[code] || [`Exited with code ${code}.`, '/doctor'];
    return { meaning, next };
}

export function renderHelp(name) {
    if (name) {
        const { command, error } = resolveCommand([name]);
        if (!command) return error;
        const lines = [c.bold(`/${command.name}`) + c.dim(`  ${command.summary}`), '', `  ${command.usage}`];
        if (command.flags?.length) lines.push('', `  Flags: ${command.flags.join(' ')}`);
        if (command.script) lines.push('', c.dim(`  Same as: node ${[command.script, ...(command.presetArgs || [])].join(' ')} [flags]`));
        return lines.join('\n');
    }
    const width = Math.max(...COMMANDS.map(cmd => cmd.name.length)) + 3;
    const groups = [...new Set(COMMANDS.map(cmd => cmd.group))];
    const lines = [];
    for (const group of groups) {
        lines.push(c.bold(group));
        for (const cmd of COMMANDS.filter(item => item.group === group)) {
            lines.push(`  ${c.cyan(pad(`/${cmd.name}`, width))}${cmd.summary}`);
        }
        lines.push('');
    }
    lines.push(c.dim('Tab completes commands, flags and values. Unique prefixes work: /doc runs /doctor.'));
    return lines.join('\n');
}

export function table(headers, rows) {
    const widths = headers.map((header, i) => Math.max(stripAnsi(header).length, ...rows.map(row => stripAnsi(row[i] ?? '').length)));
    const line = (left, mid, right) => left + widths.map(w => '─'.repeat(w + 2)).join(mid) + right;
    const row = cells => '│' + cells.map((cell, i) => ` ${pad(cell ?? '', widths[i])} `).join('│') + '│';
    return [line('┌', '┬', '┐'), row(headers.map(header => c.bold(header))), line('├', '┼', '┤'), ...rows.map(row), line('└', '┴', '┘')].join('\n');
}

const statusText = status => status === 'passed' ? c.green('✔ passed')
    : status === 'skipped' ? c.yellow('⏭ skipped')
        : status === 'failed' ? c.red('✖ failed') : c.yellow('! errored');

export function renderReport(report, file) {
    const lines = [c.dim(file)];
    if (report.tool === 'gp-api-validator') {
        const s = report.summary;
        lines.push(`${c.bold('Endpoint validation')}  ${report.timestamp}`,
            `${c.green(`${s.passed} passed`)}  ${c.yellow(`${s.skipped ?? 0} skipped`)}  ${c.red(`${s.failed} failed`)}  ${c.yellow(`${s.errored} errored`)}  of ${s.total}`, '');
        lines.push(table(['Endpoint', 'Result', 'Time'], report.results.map(r => [r.name, statusText(r.status), `${(r.durationMs / 1000).toFixed(1)}s`])));
        for (const r of report.results.filter(item => item.status !== 'passed')) {
            const details = r.error ? [`  ${r.error}`] : (r.failures || []).map(f => `  • ${f}`);
            for (const skipped of r.skippedScenarios || []) {
                details.push(`  ⏭ ${skipped.example} [${skipped.statuses.join(', ')}] skipped: ${skipped.reason}`);
            }
            lines.push('', c.bold(r.name), ...details);
        }
        return lines.join('\n');
    }
    if (report.tool === 'gp-api-drift-monitor') {
        const s = report.summary;
        lines.push(`${c.bold('Drift report')}  ${report.timestamp}${report.fullRun === false ? c.dim('  (partial run)') : ''}`,
            `${s.findings ? c.red(`${s.findings} finding(s)`) : c.green('No drift')} across ${s.keysWithDrift} item(s); ${s.operations} operations on ${s.apiPages} pages; ${s.liveTested} live-tested`);
        if (!report.baseline?.exists) lines.push(c.yellow('No baseline was found; run /baseline and commit baseline/.'));
        const categories = Object.entries(s.byCategory || {});
        if (categories.length) lines.push('', table(['Category', 'Findings'], categories.map(([name, count]) => [name, String(count)])));
        if (report.sdks) {
            lines.push('', table(['SDK', 'Pinned', 'Latest', 'Unreferenced endpoints', 'Field gaps'],
                Object.values(report.sdks).map(sdk => [sdk.language, sdk.pinnedVersion ?? '?', sdk.latestVersion ?? '?', String(sdk.endpointsNotReferenced), String(sdk.fieldGaps)])));
        }
        const lifecycle = report.paymentLifecycle;
        if (lifecycle?.steps?.length) {
            lines.push('', c.bold('Sandbox sale → retrieve → refund'),
                table(['Step', 'Result', 'HTTP', 'Note'], lifecycle.steps.map(step => [step.name, step.outcome, String(step.statusCode ?? '—'), step.note || step.errorCode || ''])));
        } else if (lifecycle?.error) {
            lines.push('', c.yellow(`Sandbox lifecycle could not run: ${lifecycle.error}`));
        }
        const findings = report.findings || [];
        if (findings.length) {
            lines.push('', c.bold('Findings'));
            for (const item of findings.slice(0, 25)) {
                const color = item.severity === 'breaking' ? c.red : item.severity === 'info' ? c.dim : c.yellow;
                lines.push(`  ${color('•')} ${c.cyan(item.key)} [${item.category}] ${item.title}`);
            }
            if (findings.length > 25) lines.push(c.dim(`  …and ${findings.length - 25} more (see the Markdown summary)`));
        }
        return lines.join('\n');
    }
    return `${lines[0]}\n${c.yellow('Not a validator or drift report.')}`;
}

export async function listReports(dir = path.join(process.cwd(), 'results')) {
    let names;
    try {
        names = await fs.readdir(dir);
    } catch {
        return [];
    }
    const reports = [];
    for (const name of names.filter(f => f.endsWith('.json'))) {
        const file = path.join(dir, name);
        const stat = await fs.stat(file);
        if (stat.isFile()) reports.push({ file, name, modified: stat.mtime });
    }
    return reports.sort((a, b) => b.modified - a.modified);
}

export function credentialStatus(envVars) {
    const configured = value => Boolean(value) && !/^(your_|replace|example)|_here$/i.test(value);
    const environment = (envVars.GP_API_ENVIRONMENT || '').toLowerCase();
    return {
        appId: configured(envVars.GP_API_APP_ID),
        appKey: configured(envVars.GP_API_APP_KEY),
        environment: environment || null,
        sandbox: ['sandbox', 'test'].includes(environment)
    };
}

export const colorEnabled = () => Boolean(useColor());

const STARTERS = [
    ['/validate', 'check portal examples against the sandbox'],
    ['/monitor', 'check docs, API and SDKs for drift'],
    ['/doctor', 'check your setup'],
    ['/help', 'every command']
];

// Start screen: wordmark (when the terminal has room), status, and first commands.
export function renderWelcome(status, { columns = 80, rows = 24 } = {}) {
    const art = BANNER.split('\n').filter(line => line.trim());
    const artWidth = Math.max(...art.map(line => line.length));
    const lines = [''];
    if (columns > artWidth && rows >= 16) lines.push(...art.map(line => c.cyan(line)), '');
    lines.push(`  ${c.bold('GP API Validator')}  ${c.dim('keep portal docs, sandbox API and SDKs in sync')}`);
    const credentials = status.appId && status.appKey ? c.green('app credentials configured') : c.yellow('app credentials missing · run /doctor');
    lines.push(`  ${environmentBadge(status)}  ${credentials}`, '');
    for (const [name, description] of STARTERS) lines.push(`  ${c.cyan(name.padEnd(12))}${c.dim(description)}`);
    lines.push('', c.dim('  Type / for commands · Tab completes · ↑ history · Ctrl+C clears · /exit leaves'), '');
    return lines.join('\n');
}

export function environmentBadge(status) {
    if (!status.environment) return c.badge('NO ENV', 'yellow');
    return status.sandbox ? c.badge(status.environment.toUpperCase(), 'green') : c.badge(`${status.environment.toUpperCase()} (blocked)`, 'red');
}

export const fileExists = file => existsSync(file);
