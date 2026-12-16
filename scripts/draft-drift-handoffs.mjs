#!/usr/bin/env node
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export function draftHandoffs(report, routes, { runUrl, repository } = {}) {
    if (!Array.isArray(report.findings)) throw new Error('Report must contain a findings array');
    const lines = [
        '# Drift handoff drafts',
        '',
        'These are unverified drafts, not notifications or implemented fixes. Review evidence, remove sensitive data,',
        'confirm ownership and check for existing issues before sharing or opening a PR.',
        'Do not accept unresolved gaps into the baseline just to clear findings.',
        '',
        `Run: ${runUrl || 'TBD'}`,
        `Report timestamp: ${report.timestamp || 'TBD'}`,
        `Run scope: ${report.fullRun === true ? 'full' : report.fullRun === false ? 'partial' : 'unknown'}`,
        ''
    ];
    if (report.findings.length === 0) lines.push('No findings in this report.', '');

    for (const finding of report.findings) {
        if (!finding.id || !finding.key || !finding.category || !finding.title || !Array.isArray(finding.details)) {
            throw new Error('Every finding must have an id, key, category, title and details array');
        }
        const sdk = finding.sdk || (finding.key.startsWith('sdk:') ? finding.key.slice(4) : null);
        const categoryRoute = routes[finding.category] || {};
        const sdkRoute = (sdk && routes[`${finding.category}:${sdk}`]) || {};
        const owner = sdkRoute.owner || categoryRoute.owner || 'TBD';
        const destination = sdkRoute.repository || categoryRoute.repository || 'TBD';
        const query = encodeURIComponent(`is:issue label:api-drift "${finding.key}"`);
        lines.push(
            `## ${finding.title}`,
            '',
            `- Finding ID: \`${finding.id}\``,
            `- Key: \`${finding.key}\``,
            `- Category: \`${finding.category}\``,
            `- SDK: ${sdk || 'TBD / not applicable'}`,
            `- Proposed owner: ${owner}`,
            `- Proposed repository: ${destination}`,
            `- Validator issue: ${repository ? `find the matching key in [validator issues](https://github.com/${repository}/issues?q=${query})` : 'TBD'}`,
            `- Documentation: ${finding.docsUrl || 'TBD'}`,
            '',
            '### Issue handoff draft',
            '',
            `**Subject:** ${finding.title}`,
            '',
            '**Evidence (unverified):**',
            ...(finding.details.length ? finding.details.map(detail => `- ${detail}`) : ['- See the linked run report for details.']),
            '',
            '**Triage before sending:** reproduce, decide whether the docs, API, SDK, or validator is responsible,',
            'confirm the owner and destination, and link any existing issue.',
            '',
            '### Fix PR outline (only if a code or documentation fix is needed)',
            '',
            '- Target repository and branch: TBD after triage',
            '- Linked owner issue: TBD',
            '- Proposed change: TBD after inspecting the owning project',
            '- Validation: reproduce the finding, add an appropriate regression check, and rerun the validator.',
            '- Review and open the PR manually; no patch or PR has been created.',
            ''
        );
    }
    return lines.join('\n');
}

async function main() {
    const [reportPath = 'results/drift-report.json', outputPath = 'results/drift-handoffs.md'] = process.argv.slice(2);
    const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
    const routes = JSON.parse(await fs.readFile('.github/drift-routing.json', 'utf8'));
    const repository = process.env.GITHUB_REPOSITORY;
    const runUrl = repository && process.env.GITHUB_RUN_ID
        ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}`
        : null;
    await fs.writeFile(outputPath, draftHandoffs(report, routes, { runUrl, repository }));
    console.log(`Handoff drafts written to ${outputPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
