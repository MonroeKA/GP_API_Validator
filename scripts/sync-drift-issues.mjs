#!/usr/bin/env node
// Syncs a drift report (monitor.js output) to GitHub issues:
//   - one open issue per drifted key (an operation such as `links#post-links`, an
//     API page `api:links`, an SDK `sdk:node`, or `portal`), deduplicated via a
//     hidden marker in the issue body;
//   - when that key's findings change, the issue body is updated and a comment is added;
//   - when a key the run checked (report.coveredKeys) has no findings any more, its
//     open issue is closed.
//
// Usage: GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/sync-drift-issues.mjs [results/drift-report.json] [--dry-run] [--run-url URL]
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';

const LABEL = 'api-drift';
const KEY_MARKER = /<!-- drift-key: (.+?) -->/;
const HASH_MARKER = /<!-- drift-hash: ([a-f0-9]+) -->/;
const CATEGORIES_MARKER = /<!-- drift-categories: (.*?) -->/;
const MAX_BODY = 60000;

export function findingsHash(findings) {
    return createHash('sha256').update(findings.map(item => item.id).sort().join('\n')).digest('hex').slice(0, 16);
}

export function issueTitle(key, findings) {
    const categories = [...new Set(findings.map(item => item.category))].sort().join(', ');
    return `[API drift] ${key} (${categories})`;
}

export function issueBody(key, findings, { runUrl, timestamp } = {}) {
    const docsUrl = findings.find(item => item.docsUrl)?.docsUrl;
    const categories = [...new Set(findings.map(item => item.category))].sort();
    const lines = [
        `<!-- drift-key: ${key} -->`,
        `<!-- drift-hash: ${findingsHash(findings)} -->`,
        `<!-- drift-categories: ${categories.join(',')} -->`,
        `The drift monitor found **${findings.length}** finding(s) for \`${key}\`.`,
        ''
    ];
    if (docsUrl) lines.push(`Docs: ${docsUrl}`, '');
    for (const item of findings) {
        lines.push(`### [${item.category} / ${item.severity}] ${item.title}`);
        item.details.forEach(detail => lines.push(`- ${detail}`));
        lines.push('', `<sub>finding id \`${item.id}\`</sub>`, '');
    }
    lines.push('---');
    if (runUrl) lines.push(`Last seen in ${runUrl}${timestamp ? ` (${timestamp})` : ''}.`, '');
    lines.push('This issue is managed by `scripts/sync-drift-issues.mjs` and closes automatically once the drift is resolved',
        '(docs, API or SDK fixed, or the docs change accepted into `baseline/`). To silence a finding, add it to `ignore` in `monitor.config.json`.');
    const body = lines.join('\n');
    return body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n\n…truncated — see the run's drift report artifact.` : body;
}

function issueCategories(issue) {
    const marker = issue.body?.match(CATEGORIES_MARKER)?.[1];
    if (marker) return marker.split(',').filter(Boolean);
    return [...new Set([...issue.body.matchAll(/^### \[([^/\]]+) \//gm)].map(match => match[1]))];
}

// Pure planning step so it can be unit-tested without GitHub.
export function planIssueSync(report, openIssues) {
    const groups = new Map();
    for (const item of report.findings) {
        if (!groups.has(item.key)) groups.set(item.key, []);
        groups.get(item.key).push(item);
    }
    const covered = new Set(report.coveredKeys || []);
    const issuesByKey = new Map();
    for (const issue of openIssues) {
        const key = issue.body?.match(KEY_MARKER)?.[1];
        if (key && !issuesByKey.has(key)) issuesByKey.set(key, issue);
    }

    const actions = [];
    for (const [key, findings] of groups) {
        const issue = issuesByKey.get(key);
        if (!issue) {
            actions.push({ type: 'create', key, findings });
        } else if (issueCategories(issue).some(category => !(report.categoryCoverage?.[key] || []).includes(category))) {
            actions.push({ type: 'unchanged', key, issue });
        } else if (issue.body.match(HASH_MARKER)?.[1] !== findingsHash(findings)) {
            actions.push({ type: 'update', key, findings, issue });
        } else {
            actions.push({ type: 'unchanged', key, issue });
        }
    }
    for (const [key, issue] of issuesByKey) {
        const categories = issueCategories(issue);
        const checkedCategories = report.categoryCoverage?.[key] || [];
        if (!groups.has(key) && covered.has(key) && categories.length > 0
            && categories.every(category => checkedCategories.includes(category))) {
            actions.push({ type: 'close', key, issue });
        }
    }
    return actions;
}

function parseArgs(argv) {
    const args = { report: 'results/drift-report.json', dryRun: false, runUrl: null };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--dry-run') args.dryRun = true;
        else if (argv[i] === '--run-url') args.runUrl = argv[++i];
        else args.report = argv[i];
    }
    if (!args.runUrl && process.env.GITHUB_RUN_ID) {
        args.runUrl = `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
    }
    return args;
}

function githubClient(token, repository) {
    const api = process.env.GITHUB_API_URL || 'https://api.github.com';
    return async function request(method, urlPath, body) {
        const response = await fetch(`${api}/repos/${repository}${urlPath}`, {
            method,
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
                ...(body ? { 'Content-Type': 'application/json' } : {})
            },
            body: body ? JSON.stringify(body) : undefined
        });
        if (!response.ok) {
            const error = new Error(`${method} ${urlPath} failed: ${response.status} ${await response.text()}`);
            error.status = response.status;
            throw error;
        }
        return response.status === 204 ? null : response.json();
    };
}

async function listOpenDriftIssues(request) {
    const issues = [];
    for (let page = 1; ; page++) {
        const batch = await request('GET', `/issues?state=open&labels=${LABEL}&per_page=100&page=${page}`);
        issues.push(...batch.filter(issue => !issue.pull_request));
        if (batch.length < 100) return issues;
    }
}

async function ensureLabel(request) {
    try {
        await request('GET', `/labels/${LABEL}`);
    } catch (error) {
        if (error.status !== 404) throw error;
        await request('POST', '/labels', { name: LABEL, color: 'd93f0b', description: 'Docs / API / SDK drift found by the nightly drift monitor' });
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const report = JSON.parse(await fs.readFile(args.report, 'utf8'));
    const token = process.env.GITHUB_TOKEN;
    const repository = process.env.GITHUB_REPOSITORY;
    if (!args.dryRun && (!token || !repository)) {
        throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required (or pass --dry-run)');
    }

    const request = args.dryRun ? null : githubClient(token, repository);
    const openIssues = args.dryRun ? [] : await listOpenDriftIssues(request);
    const actions = planIssueSync(report, openIssues);
    const bodyOptions = { runUrl: args.runUrl, timestamp: report.timestamp };
    if (!args.dryRun && actions.some(action => action.type === 'create')) await ensureLabel(request);

    for (const action of actions) {
        console.log(`${action.type.padEnd(9)} ${action.key}${action.issue ? ` (#${action.issue.number})` : ''}`);
        if (args.dryRun) continue;
        if (action.type === 'create') {
            const issue = await request('POST', '/issues', {
                title: issueTitle(action.key, action.findings),
                body: issueBody(action.key, action.findings, bodyOptions),
                labels: [LABEL]
            });
            console.log(`          → #${issue.number}`);
        } else if (action.type === 'update') {
            await request('PATCH', `/issues/${action.issue.number}`, {
                title: issueTitle(action.key, action.findings),
                body: issueBody(action.key, action.findings, bodyOptions)
            });
            await request('POST', `/issues/${action.issue.number}/comments`, {
                body: `The drift for \`${action.key}\` changed${args.runUrl ? ` in ${args.runUrl}` : ''}. Current findings:\n\n${action.findings.map(item => `- [${item.category}] ${item.title}`).join('\n')}`
            });
        } else if (action.type === 'close') {
            await request('POST', `/issues/${action.issue.number}/comments`, {
                body: `✅ No drift found for \`${action.key}\`${args.runUrl ? ` in ${args.runUrl}` : ''}. Closing automatically.`
            });
            await request('PATCH', `/issues/${action.issue.number}`, { state: 'closed', state_reason: 'completed' });
        }
    }
    const count = type => actions.filter(action => action.type === type).length;
    console.log(`\nCreated ${count('create')}, updated ${count('update')}, unchanged ${count('unchanged')}, closed ${count('close')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        console.error(error.message);
        process.exit(1);
    });
}
