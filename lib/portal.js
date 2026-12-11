// Developer-portal access layer. The portal (developer.globalpayments.com) renders
// each API reference page from an OpenAPI 3 document and exposes that document via
// an "OpenAPI.json" export button. Using that export as the source of truth is far
// more robust than scraping the rendered DOM, so everything here is limited to:
//   1. discovering which API reference pages/operations exist (left nav), and
//   2. downloading each page's OpenAPI document via the export button.
import { firefox } from 'playwright';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

export const PORTAL_ORIGIN = 'https://developer.globalpayments.com';
// Any API reference page renders the full "API References" nav; accounts is stable.
const DISCOVERY_PAGE = `${PORTAL_ORIGIN}/api/accounts`;
const NON_REFERENCE_SLUGS = new Set(['definitions']);

export class PortalStructureError extends Error {
    constructor(message) {
        super(message);
        this.name = 'PortalStructureError';
    }
}

export async function launchPortalBrowser() {
    return firefox.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
        timeout: 120000
    });
}

async function openPortalPage(browser, url) {
    const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1600, height: 1000 } });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.setDefaultNavigationTimeout(60000);
    try {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
    } catch (error) {
        console.log(`   Navigation did not fully settle: ${error.message}`);
    }
    await page.locator('#gp-left-nav, main').first().waitFor({ state: 'attached', timeout: 30000 });
    await page.locator('#onetrust-accept-btn-handler').click({ timeout: 3000 }).catch(() => {});
    return { context, page };
}

// Accepts current (/api/links#post-links) and legacy (/api/links#/Create%20a%20link/post-links)
// portal deep links and returns { slug, operationId }.
export function parsePortalApiUrl(url) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    if (!/developer\.globalpayments\.com$/i.test(parsed.hostname)) return null;
    const match = parsed.pathname.match(/^\/api\/([^/]+)\/?$/);
    if (!match || NON_REFERENCE_SLUGS.has(match[1])) return null;

    const hash = decodeURIComponent(parsed.hash.replace(/^#/, ''));
    const operationId = hash ? hash.split('/').filter(Boolean).at(-1) : null;
    return { slug: match[1], operationId: operationId || null };
}

export function portalOperationUrl(slug, operationId) {
    return `${PORTAL_ORIGIN}/api/${slug}#${operationId}`;
}

// Reads the "API References" left nav: every /api/<slug>#<operationId> link with
// the HTTP method badge rendered next to it.
async function readNavOperations(page) {
    return page.evaluate(() => {
        const nav = document.querySelector('#gp-left-nav') || document;
        return Array.from(nav.querySelectorAll('a[href^="/api/"]'))
            .map(anchor => {
                const match = anchor.getAttribute('href').match(/^\/api\/([^/#?]+)#(.+)$/);
                if (!match) return null;
                const badge = Array.from(anchor.querySelectorAll('span'))
                    .map(span => span.textContent.trim())
                    .find(text => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(text));
                const label = anchor.textContent.replace(badge || '', '').trim();
                return { slug: match[1], operationId: decodeURIComponent(match[2]), method: badge || null, label };
            })
            .filter(Boolean);
    });
}

export async function discoverApiOperations(browser) {
    const { context, page } = await openPortalPage(browser, DISCOVERY_PAGE);
    try {
        const operations = (await readNavOperations(page))
            .filter(op => !NON_REFERENCE_SLUGS.has(op.slug));
        if (operations.length === 0) {
            throw new PortalStructureError(`No API operations found in the portal navigation at ${DISCOVERY_PAGE}`);
        }
        const seen = new Set();
        return operations.filter(op => {
            const key = `${op.slug}#${op.operationId}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    } finally {
        await context.close();
    }
}

export async function downloadOpenApiSpec(browser, slug) {
    const url = `${PORTAL_ORIGIN}/api/${slug}`;
    const { context, page } = await openPortalPage(browser, url);
    try {
        const exportButton = page.locator('button', { hasText: /^\s*OpenAPI\.json\s*$/ }).first();
        try {
            await exportButton.waitFor({ state: 'attached', timeout: 30000 });
        } catch {
            throw new PortalStructureError(`The "OpenAPI.json" export button was not found on ${url}`);
        }

        const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
        // The button is sometimes laid out off-screen, so dispatch the click directly.
        await exportButton.evaluate(button => button.click());
        const download = await downloadPromise;

        const tempFile = path.join(os.tmpdir(), `gp-openapi-${slug}-${Date.now()}.json`);
        await download.saveAs(tempFile);
        const raw = await fs.readFile(tempFile, 'utf8');
        await fs.rm(tempFile, { force: true });

        let spec;
        try {
            spec = JSON.parse(raw);
        } catch (error) {
            throw new PortalStructureError(`OpenAPI.json exported from ${url} is not valid JSON: ${error.message}`);
        }
        if (!spec.openapi || !spec.paths) {
            throw new PortalStructureError(`OpenAPI.json exported from ${url} is missing "openapi"/"paths"`);
        }
        return spec;
    } finally {
        await context.close();
    }
}

export async function withPortalBrowser(fn) {
    const browser = await launchPortalBrowser();
    try {
        return await fn(browser);
    } finally {
        await browser.close();
    }
}
