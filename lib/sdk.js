// SDK-side drift checks:
//   - which pinned SDK version the validator verifies against,
//   - the latest version published to each package registry, and
//   - a static "does this SDK reference the documented endpoint/fields" scan.
// The scan is a heuristic over string literals in the SDK sources (Node.js/PHP
// source files, Java class-file constant pools). It is used to spot *new* gaps
// relative to a baseline, not as an authoritative compatibility statement.
import { promises as fs } from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const SDKS = [
    {
        id: 'node',
        language: 'Node.js',
        packageName: 'globalpayments-api',
        registry: 'npm',
        async pinnedVersion() {
            const manifest = JSON.parse(await fs.readFile(path.join(repoRoot, 'node_modules', 'globalpayments-api', 'package.json'), 'utf8'));
            return manifest.version;
        },
        async latestVersion() {
            const response = await fetchJson('https://registry.npmjs.org/globalpayments-api/latest');
            return response.version;
        },
        async sourceLiterals() {
            const files = await listFiles(path.join(repoRoot, 'node_modules', 'globalpayments-api', 'lib', 'src'), file => file.endsWith('.js'));
            // Compiled JS sets request fields via unquoted keys / property access.
            return literalsFromSourceFiles(files, { includeIdentifiers: true });
        }
    },
    {
        id: 'php',
        language: 'PHP',
        packageName: 'globalpayments/php-sdk',
        registry: 'packagist',
        async pinnedVersion() {
            const lock = JSON.parse(await fs.readFile(path.join(repoRoot, 'sdk-verifiers', 'php', 'composer.lock'), 'utf8'));
            return lock.packages.find(pkg => pkg.name === 'globalpayments/php-sdk')?.version?.replace(/^v/, '');
        },
        async latestVersion() {
            const response = await fetchJson('https://repo.packagist.org/p2/globalpayments/php-sdk.json');
            return latestStable((response.packages?.['globalpayments/php-sdk'] || []).map(pkg => pkg.version));
        },
        async sourceLiterals() {
            const files = await listFiles(path.join(repoRoot, 'sdk-verifiers', 'php', 'vendor', 'globalpayments', 'php-sdk', 'src'), file => file.endsWith('.php'));
            return literalsFromSourceFiles(files);
        }
    },
    {
        id: 'java',
        language: 'Java',
        packageName: 'com.globalpayments:globalpayments-sdk',
        registry: 'maven',
        async pinnedVersion() {
            const pom = await fs.readFile(path.join(repoRoot, 'sdk-verifiers', 'java', 'pom.xml'), 'utf8');
            return pom.match(/<artifactId>globalpayments-sdk<\/artifactId>\s*<version>([^<]+)<\/version>/)?.[1];
        },
        async latestVersion() {
            const response = await fetch('https://repo1.maven.org/maven2/com/globalpayments/globalpayments-sdk/maven-metadata.xml');
            if (!response.ok) throw new Error(`Maven Central returned ${response.status}`);
            const xml = await response.text();
            return xml.match(/<release>([^<]+)<\/release>/)?.[1] || latestStable([...xml.matchAll(/<version>([^<]+)<\/version>/g)].map(m => m[1]));
        },
        async sourceLiterals() {
            const classpath = await fs.readFile(path.join(repoRoot, 'sdk-verifiers', 'java', 'classpath.txt'), 'utf8');
            const jar = classpath.trim().split(path.delimiter).find(entry => /globalpayments-sdk-[^\\/]*\.jar$/.test(entry));
            if (!jar) throw new Error('globalpayments-sdk jar not found in sdk-verifiers/java/classpath.txt');
            const literals = new Set();
            for (const { name, data } of readZipEntries(await fs.readFile(jar))) {
                if (name.endsWith('.class')) classFileStrings(data).forEach(value => literals.add(value));
            }
            return literals;
        }
    }
];

async function fetchJson(url) {
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`${url} returned ${response.status}`);
    return response.json();
}

export function compareVersions(a, b) {
    const parts = value => String(value).replace(/^v/, '').split(/[.-]/).map(part => (/^\d+$/.test(part) ? Number(part) : part));
    const left = parts(a);
    const right = parts(b);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const x = left[i] ?? 0;
        const y = right[i] ?? 0;
        if (x === y) continue;
        if (typeof x === 'number' && typeof y === 'number') return x - y;
        return String(x).localeCompare(String(y));
    }
    return 0;
}

function latestStable(versions) {
    return versions
        .map(version => String(version).replace(/^v/, ''))
        .filter(version => /^\d+(\.\d+)*$/.test(version))
        .sort(compareVersions)
        .at(-1) || null;
}

async function listFiles(directory, predicate) {
    const results = [];
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) results.push(...await listFiles(fullPath, predicate));
        else if (predicate(fullPath)) results.push(fullPath);
    }
    return results;
}

async function literalsFromSourceFiles(files, { includeIdentifiers = false } = {}) {
    const literals = new Set();
    for (const file of files) {
        const source = await fs.readFile(file, 'utf8');
        for (const match of source.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
            literals.add(match[2]);
        }
        if (includeIdentifiers) {
            for (const match of source.matchAll(/[A-Za-z_$][\w$]*/g)) literals.add(match[0]);
        }
    }
    return literals;
}

// Minimal ZIP reader (stored + deflate entries) so jars can be scanned without
// adding a dependency.
export function readZipEntries(buffer) {
    let eocd = -1;
    for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
        if (buffer.readUInt32LE(i) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) throw new Error('Not a ZIP archive');

    const entries = [];
    const count = buffer.readUInt16LE(eocd + 10);
    let offset = buffer.readUInt32LE(eocd + 16);
    for (let i = 0; i < count; i++) {
        const method = buffer.readUInt16LE(offset + 10);
        const compressedSize = buffer.readUInt32LE(offset + 20);
        const nameLength = buffer.readUInt16LE(offset + 28);
        const extraLength = buffer.readUInt16LE(offset + 30);
        const commentLength = buffer.readUInt16LE(offset + 32);
        const localOffset = buffer.readUInt32LE(offset + 42);
        const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
        offset += 46 + nameLength + extraLength + commentLength;

        const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
        const raw = buffer.subarray(dataStart, dataStart + compressedSize);
        if (method === 0) entries.push({ name, data: raw });
        else if (method === 8) entries.push({ name, data: zlib.inflateRawSync(raw) });
    }
    return entries;
}

// Returns the CONSTANT_Utf8 entries of a Java class file's constant pool, which
// is where Java string literals (and member names) live.
export function classFileStrings(data) {
    const strings = [];
    if (data.length < 10 || data.readUInt32BE(0) !== 0xCAFEBABE) return strings;
    const count = data.readUInt16BE(8);
    let offset = 10;
    for (let index = 1; index < count; index++) {
        const tag = data[offset];
        switch (tag) {
            case 1: {
                const length = data.readUInt16BE(offset + 1);
                strings.push(data.toString('utf8', offset + 3, offset + 3 + length));
                offset += 3 + length;
                break;
            }
            case 3: case 4: offset += 5; break;
            case 5: case 6: offset += 9; index++; break;
            case 7: case 8: case 16: case 19: case 20: offset += 3; break;
            case 9: case 10: case 11: case 12: case 17: case 18: offset += 5; break;
            case 15: offset += 4; break;
            default: return strings;
        }
    }
    return strings;
}

function buildIndex(literals) {
    const exact = new Set();
    const segments = new Set();
    for (const literal of literals) {
        if (literal.length > 300) continue;
        exact.add(literal);
        for (const segment of literal.split(/[/?{}$:\s]+/)) {
            if (segment) segments.add(segment.toLowerCase());
        }
    }
    return { exact, segments };
}

function staticPathSegments(apiPath) {
    return apiPath.split('/').filter(segment => segment && !segment.includes('{')).map(segment => segment.toLowerCase());
}

function requestFieldNames(operation) {
    const names = new Set();
    for (const fieldPath of Object.keys(operation.requestBody?.fields || {})) {
        const name = fieldPath.split('.').at(-1).replace(/\[\]$/, '');
        if (name) names.add(name);
    }
    return [...names].sort();
}

// `docsSnapshots` is { slug: buildDocsSnapshot(...) }.
export function computeCoverage(docsSnapshots, literals) {
    const index = buildIndex(literals);
    const operations = {};
    for (const snapshot of Object.values(docsSnapshots)) {
        for (const operation of Object.values(snapshot.operations)) {
            const endpointReferenced = staticPathSegments(operation.path).every(segment => index.segments.has(segment));
            const missingFields = requestFieldNames(operation).filter(name => !index.exact.has(name));
            operations[operation.key] = { endpointReferenced, missingFields };
        }
    }
    return operations;
}

export async function collectSdkState(docsSnapshots, { checkRegistries = true } = {}) {
    const state = {};
    for (const sdk of SDKS) {
        const entry = { language: sdk.language, packageName: sdk.packageName, pinnedVersion: null, latestVersion: null, coverage: null, errors: [] };
        try {
            entry.pinnedVersion = await sdk.pinnedVersion();
        } catch (error) {
            entry.errors.push(`Could not read pinned version: ${error.message}`);
        }
        if (checkRegistries) {
            try {
                entry.latestVersion = await sdk.latestVersion();
            } catch (error) {
                entry.errors.push(`Could not read latest ${sdk.registry} version: ${error.message}`);
            }
        }
        try {
            entry.coverage = computeCoverage(docsSnapshots, await sdk.sourceLiterals());
        } catch (error) {
            entry.errors.push(`Could not scan SDK sources: ${error.message}`);
        }
        state[sdk.id] = entry;
    }
    return state;
}
