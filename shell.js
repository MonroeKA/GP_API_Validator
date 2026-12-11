#!/usr/bin/env node
// Terminal interface for the GP API Validator.
//
//   gp-validator                      interactive shell with slash commands
//   gp-validator doctor               run one command and exit with its code
//   echo "/endpoints" | gp-validator  run commands read from stdin
//
// /validate, /monitor, and /baseline run cli.js and monitor.js unchanged, so
// flags, reports, and exit codes match CI exactly.

import { spawn, spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import {
    BANNER, ROOT, c, complete, credentialStatus, environmentBadge, exitNote, fileExists,
    listReports, normalizeValidateArgs, renderHelp, renderReport, resolveCommand, table, tokenize
} from './lib/shell.js';

const HISTORY_FILE = path.join(os.homedir(), '.gp-api-validator-history');
const HISTORY_SIZE = 500;
const out = (text = '') => process.stdout.write(`${text}\n`);

async function loadEnv() {
    const { loadEnvVars } = await import('./lib/pipeline.js');
    return loadEnvVars();
}

function runScript(command, args) {
    const childArgs = [path.join(ROOT, command.script), ...(command.presetArgs || []), ...args];
    return new Promise(resolve => {
        const ignoreInterrupt = () => {};
        process.on('SIGINT', ignoreInterrupt); // Ctrl+C stops the child, not the shell
        const child = spawn(process.execPath, childArgs, { stdio: 'inherit', cwd: process.cwd() });
        child.on('error', error => {
            out(c.red(`Could not start ${command.script}: ${error.message}`));
            resolve(2);
        });
        child.on('exit', (code, signal) => {
            process.off('SIGINT', ignoreInterrupt);
            resolve(code ?? (signal ? 130 : 2));
        });
    });
}

async function readJson(file) {
    return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function showEndpoints() {
    const file = path.join(ROOT, 'endpoints.json');
    const endpoints = await readJson(file);
    out(table(['Endpoint', 'Live test', 'Docs URL'], endpoints.map(entry => typeof entry === 'string'
        ? [entry, 'yes', entry]
        : [entry.name || entry.url, entry.liveTest === false ? c.dim('extract only') : c.green('yes'), c.dim(entry.url)])));
    out(c.dim(`${endpoints.length} endpoint(s) in ${path.relative(process.cwd(), file) || file}. The nightly /monitor discovers every portal operation separately.`));
    return 0;
}

async function showPages() {
    const dir = path.join(ROOT, 'baseline', 'docs');
    let files;
    try {
        files = (await fs.readdir(dir)).filter(f => f.endsWith('.json')).sort();
    } catch {
        out(c.yellow('No baseline found. Run /baseline to download the current portal state.'));
        return 1;
    }
    let total = 0;
    const rows = [];
    for (const file of files) {
        const page = await readJson(path.join(dir, file));
        const count = Object.keys(page.operations || {}).length;
        total += count;
        rows.push([page.slug || file.slice(0, -5), page.title || '', page.version || '', String(count)]);
    }
    out(table(['Slug', 'Title', 'Version', 'Operations'], rows));
    out(c.dim(`${total} operation(s) on ${rows.length} page(s). Use a slug with /monitor --only <slug>.`));
    return 0;
}

async function showReports() {
    const reports = await listReports();
    if (reports.length === 0) {
        out(c.dim('No reports in results/ yet. Run /validate or /monitor.'));
        return 0;
    }
    out(table(['Report', 'Saved'], reports.slice(0, 20).map(r => [path.relative(process.cwd(), r.file), r.modified.toLocaleString()])));
    return 0;
}

async function showReport(args) {
    const target = args[0] && args[0] !== 'latest' ? path.resolve(process.cwd(), args[0]) : null;
    let file = target;
    if (!file) {
        const reports = [];
        for (const r of await listReports()) {
            const report = await readJson(r.file).catch(() => null);
            if (['gp-api-validator', 'gp-api-drift-monitor'].includes(report?.tool)) reports.push(r);
            if (reports.length) break;
        }
        file = reports[0]?.file;
    }
    if (!file) {
        out(c.dim('No validation or drift reports found. Run /validate or /monitor first.'));
        return 1;
    }
    try {
        out(renderReport(await readJson(file), path.relative(process.cwd(), file)));
        return 0;
    } catch (error) {
        out(c.red(`Could not read ${file}: ${error.message}`));
        return 1;
    }
}

function toolVersion(command, args) {
    // Windows needs a shell to resolve mvn.cmd/composer.bat; args are fixed literals.
    const result = process.platform === 'win32'
        ? spawnSync([command, ...args].join(' '), { encoding: 'utf8', shell: true, timeout: 15000 })
        : spawnSync(command, args, { encoding: 'utf8', timeout: 15000 });
    if (result.status !== 0) return null;
    return `${result.stdout}${result.stderr}`.split('\n').map(line => line.trim()).find(Boolean) || 'installed';
}

async function doctor() {
    const rows = [];
    const check = (name, state, detail) => rows.push({ name, state, detail });

    const major = Number(process.versions.node.split('.')[0]);
    check('Node.js', major >= 18 ? 'ok' : 'fail', `v${process.versions.node}${major >= 18 ? '' : ' (18 or newer required)'}`);

    const env = credentialStatus(await loadEnv());
    check('GP_API_APP_ID', env.appId ? 'ok' : 'warn', env.appId ? 'configured' : 'not set; live sandbox checks will fail');
    check('GP_API_APP_KEY', env.appKey ? 'ok' : 'warn', env.appKey ? 'configured (hidden)' : 'not set; live sandbox checks will fail');
    check('GP_API_ENVIRONMENT', env.sandbox ? 'ok' : env.environment ? 'fail' : 'warn',
        env.sandbox ? env.environment : env.environment ? `${env.environment} is refused; use sandbox or test` : 'not set; use sandbox');

    try {
        const { firefox } = await import('playwright');
        const browser = firefox.executablePath();
        check('Playwright Firefox', fileExists(browser) ? 'ok' : 'fail', fileExists(browser) ? 'installed' : 'missing; run npx playwright install firefox');
    } catch (error) {
        check('Playwright Firefox', 'fail', `playwright not installed (${error.message}); run npm install`);
    }

    try {
        const endpoints = await readJson(path.join(ROOT, 'endpoints.json'));
        check('endpoints.json', Array.isArray(endpoints) && endpoints.length ? 'ok' : 'fail', `${endpoints.length} endpoint(s)`);
    } catch (error) {
        check('endpoints.json', 'fail', error.message);
    }
    try {
        await readJson(path.join(ROOT, 'monitor.config.json'));
        check('monitor.config.json', 'ok', 'valid JSON');
    } catch (error) {
        check('monitor.config.json', 'fail', error.message);
    }
    try {
        const pages = (await fs.readdir(path.join(ROOT, 'baseline', 'docs'))).filter(f => f.endsWith('.json')).length;
        check('Drift baseline', pages ? 'ok' : 'warn', `${pages} API page(s)`);
    } catch {
        check('Drift baseline', 'warn', 'missing; run /baseline');
    }

    for (const [name, command, args] of [['Java', 'java', ['-version']], ['Maven', 'mvn', ['-v']], ['PHP', 'php', ['-v']], ['Composer', 'composer', ['--version']]]) {
        const version = toolVersion(command, args);
        check(name, version ? 'ok' : 'warn', version || 'not found; only needed for SDK verification');
    }

    const icon = { ok: c.green('✔'), warn: c.yellow('!'), fail: c.red('✖') };
    out(table(['', 'Check', 'Status'], rows.map(row => [icon[row.state], row.name, row.detail])));
    const failed = rows.filter(row => row.state === 'fail').length;
    const warned = rows.filter(row => row.state === 'warn').length;
    out(failed ? c.red(`${failed} problem(s) must be fixed.`) : warned ? c.yellow(`Ready, with ${warned} warning(s).`) : c.green('Ready.'));
    return failed ? 2 : 0;
}

function parseLine(line) {
    try {
        return tokenize(line.trim());
    } catch (error) {
        out(c.red(error.message));
        return null;
    }
}

async function execute(tokens, { interactive }) {
    if (!tokens) return 2;
    const { command, args, error } = resolveCommand(tokens);
    if (error) {
        out(c.red(error));
        return 2;
    }
    if (!command) return 0;

    let code;
    switch (command.name) {
        case 'help': out(renderHelp(args[0])); code = 0; break;
        case 'clear': process.stdout.write('\x1b[2J\x1b[3J\x1b[H'); code = 0; break;
        case 'exit': return 'exit';
        case 'endpoints': code = await showEndpoints(); break;
        case 'pages': code = await showPages(); break;
        case 'reports': code = await showReports(); break;
        case 'report': code = await showReport(args); break;
        case 'doctor': code = await doctor(); break;
        default: code = await runScript(command, command.name === 'validate' ? normalizeValidateArgs(args) : args);
    }

    if (interactive && command.script && code !== 0) {
        const note = exitNote(command.name, code);
        out(`\n${c.yellow(`Exit ${code}:`)} ${note.meaning} ${c.dim('Next:')} ${c.cyan(note.next)}`);
    }
    return code;
}

async function loadHistory() {
    try {
        return (await fs.readFile(HISTORY_FILE, 'utf8')).split('\n').filter(Boolean).reverse().slice(0, HISTORY_SIZE);
    } catch {
        return [];
    }
}

async function interactiveShell() {
    let env = credentialStatus(await loadEnv());
    out(c.cyan(BANNER));
    out(`  ${c.bold('Global Payments API Validator')}  ${environmentBadge(env)}  ${c.dim('docs · sandbox API · SDK drift')}`);
    out(c.dim('  Type /help for commands. Tab completes. Ctrl+C twice to leave.\n'));

    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        completer: line => complete(line),
        history: await loadHistory(),
        historySize: HISTORY_SIZE,
        removeHistoryDuplicates: true
    });
    const prompt = () => {
        rl.setPrompt(`${environmentBadge(env)} ${c.bold('gp-validator')} ${c.cyan('›')} `);
        rl.prompt();
    };

    let lastInterrupt = 0;
    rl.on('SIGINT', () => {
        if (rl.line) {
            rl.write(null, { ctrl: true, name: 'u' });
            lastInterrupt = 0;
            return;
        }
        if (Date.now() - lastInterrupt < 2000) {
            rl.close();
            return;
        }
        lastInterrupt = Date.now();
        out(c.dim('\n(Press Ctrl+C again to leave)'));
        prompt();
    });

    let busy = false;
    rl.on('line', async line => {
        if (busy) return;
        if (!line.trim()) return prompt();
        busy = true;
        lastInterrupt = 0;
        await fs.appendFile(HISTORY_FILE, `${line.trim()}\n`).catch(() => {});
        rl.pause();
        const ignoreInterrupt = () => out(c.dim('\n(Interrupted)'));
        process.on('SIGINT', ignoreInterrupt);
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        const result = await execute(parseLine(line), { interactive: true });
        if (process.stdin.isTTY) process.stdin.setRawMode(true);
        process.off('SIGINT', ignoreInterrupt);
        busy = false;
        if (result === 'exit') return rl.close();
        env = credentialStatus(await loadEnv());
        out();
        rl.resume();
        prompt();
    });

    await new Promise(resolve => rl.on('close', resolve));
    out(c.dim('\nBye.'));
    return 0;
}

async function runPiped() {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    let code = 0;
    for await (const line of rl) {
        if (!line.trim() || line.trim().startsWith('#')) continue;
        out(c.dim(`› ${line.trim()}`));
        const result = await execute(parseLine(line), { interactive: false });
        if (result === 'exit') break;
        if (result !== 0) code = result;
    }
    return code;
}

async function main() {
    const args = process.argv.slice(2);
    if (args.length) {
        if (['-h', '--help'].includes(args[0])) {
            out(renderHelp());
            return 0;
        }
        const result = await execute(args, { interactive: false });
        return result === 'exit' ? 0 : result;
    }
    return process.stdin.isTTY ? interactiveShell() : runPiped();
}

main()
    .then(code => process.exit(code))
    .catch(error => {
        console.error(c.red(`Shell error: ${error.message}`));
        process.exit(2);
    });
