// Pure (no I/O) helpers that turn a portal-exported OpenAPI document into:
//   - a flat list of operations,
//   - the `extractedData` shape the live tester (lib/pipeline.js) consumes, and
//   - a compact, deterministic snapshot used for docs drift detection.
import crypto from 'crypto';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const MAX_SCHEMA_DEPTH = 10;
const SANDBOX_SERVER_FALLBACK = 'https://apis.sandbox.globalpay.com/ucp';

export function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value ?? null);
}

export function hashValue(value) {
    return crypto.createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 12);
}

// Portal exports are already dereferenced today; this keeps us working if they
// start emitting local "#/components/..." references.
function resolveRef(spec, node, seen = new Set()) {
    if (!node || typeof node !== 'object' || typeof node.$ref !== 'string') return node;
    if (seen.has(node.$ref) || !node.$ref.startsWith('#/')) return {};
    seen.add(node.$ref);
    const target = node.$ref.slice(2).split('/')
        .reduce((current, part) => current?.[part.replace(/~1/g, '/').replace(/~0/g, '~')], spec);
    return resolveRef(spec, target || {}, seen);
}

function sandboxServer(spec) {
    const servers = (spec.servers || []).map(server => server.url).filter(Boolean);
    return (servers.find(url => /sandbox/i.test(url)) || servers[0] || SANDBOX_SERVER_FALLBACK).replace(/\/$/, '');
}

export function listOperations(spec, slug) {
    const operations = [];
    for (const [apiPath, rawPathItem] of Object.entries(spec.paths || {})) {
        const pathItem = resolveRef(spec, rawPathItem);
        const sharedParameters = pathItem.parameters || [];
        for (const method of HTTP_METHODS) {
            const operation = pathItem[method];
            if (!operation) continue;
            const operationId = operation.operationId || `${method}-${apiPath}`;
            operations.push({
                key: `${slug}#${operationId}`,
                slug,
                operationId,
                method: method.toUpperCase(),
                path: apiPath,
                summary: operation.summary || '',
                tags: operation.tags || [],
                operation,
                parameters: mergeParameters(spec, sharedParameters, operation.parameters || [])
            });
        }
    }
    return operations;
}

function mergeParameters(spec, shared, own) {
    const byKey = new Map();
    for (const raw of [...shared, ...own]) {
        const parameter = resolveRef(spec, raw);
        if (parameter?.name && parameter?.in) byKey.set(`${parameter.in}:${parameter.name}`, parameter);
    }
    return [...byKey.values()];
}

function parameterExample(parameter) {
    const schema = parameter.schema || {};
    return parameter.example ?? schema.example ?? schema.default
        ?? Object.values(parameter.examples || {})[0]?.value;
}

function jsonContent(spec, holder) {
    const content = resolveRef(spec, holder)?.content || {};
    const key = Object.keys(content).find(type => /json/i.test(type)) || Object.keys(content)[0];
    return key ? content[key] : null;
}

function namedExamples(spec, media) {
    if (!media) return {};
    const examples = {};
    for (const [name, raw] of Object.entries(media.examples || {})) {
        const example = resolveRef(spec, raw);
        if (example && 'value' in example) examples[name] = example.value;
    }
    if (Object.keys(examples).length === 0 && media.example !== undefined) {
        examples.default = media.example;
    }
    return examples;
}

// Flattens a JSON schema into { "a.b[].c": "type!|enum(...)" } so snapshots diff
// at field granularity instead of as opaque blobs.
export function flattenSchema(spec, schema, prefix = '', required = false, depth = 0, out = {}, seen = new Set()) {
    const node = resolveRef(spec, schema);
    if (!node || typeof node !== 'object' || depth > MAX_SCHEMA_DEPTH || seen.has(node)) return out;
    const nextSeen = new Set(seen).add(node);

    const combined = [...(node.allOf || []), ...(node.oneOf || []), ...(node.anyOf || [])];
    for (const part of combined) {
        flattenSchema(spec, part, prefix, required, depth + 1, out, nextSeen);
    }

    const type = node.type || (node.properties ? 'object' : node.items ? 'array' : combined.length ? null : 'any');
    if (prefix && type) {
        const enumPart = Array.isArray(node.enum) ? `|enum(${[...node.enum].map(String).sort().join(',')})` : '';
        out[prefix] = `${type}${required ? '!' : ''}${enumPart}`;
    }

    const requiredFields = new Set(node.required || []);
    for (const [name, child] of Object.entries(node.properties || {})) {
        flattenSchema(spec, child, prefix ? `${prefix}.${name}` : name, requiredFields.has(name), depth + 1, out, nextSeen);
    }
    if (node.items) {
        flattenSchema(spec, node.items, `${prefix}[]`, false, depth + 1, out, nextSeen);
    }
    return out;
}

function responseErrorCodes(spec, media) {
    const schema = resolveRef(spec, media?.schema);
    const errorCode = resolveRef(spec, schema?.properties?.error_code);
    return Array.isArray(errorCode?.enum) ? [...errorCode.enum].map(String).sort() : [];
}

function collectDescriptions(value, out = []) {
    if (Array.isArray(value)) {
        value.forEach(item => collectDescriptions(item, out));
    } else if (value && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) {
            if ((key === 'description' || key === 'summary') && typeof child === 'string') out.push(child.trim());
            else collectDescriptions(child, out);
        }
    }
    return out;
}

export function normalizeOperation(spec, op) {
    const { operation } = op;
    const parameters = {};
    for (const parameter of op.parameters) {
        const schema = resolveRef(spec, parameter.schema) || {};
        const enumPart = Array.isArray(schema.enum) ? `|enum(${[...schema.enum].map(String).sort().join(',')})` : '';
        parameters[`${parameter.in}:${parameter.name}`] = `${schema.type || 'any'}${parameter.required ? '!' : ''}${enumPart}`;
    }

    const requestMedia = jsonContent(spec, operation.requestBody);
    const requestExamples = namedExamples(spec, requestMedia);
    const requestBody = requestMedia ? {
        required: !!resolveRef(spec, operation.requestBody)?.required,
        fields: flattenSchema(spec, requestMedia.schema),
        examples: Object.fromEntries(Object.entries(requestExamples).map(([name, value]) => [name, hashValue(value)]))
    } : null;

    const responses = {};
    for (const [status, rawResponse] of Object.entries(operation.responses || {})) {
        const response = resolveRef(spec, rawResponse);
        const media = jsonContent(spec, response);
        responses[status] = {
            description: response?.description || '',
            fields: flattenSchema(spec, media?.schema),
            errorCodes: responseErrorCodes(spec, media),
            examples: Object.fromEntries(Object.entries(namedExamples(spec, media)).map(([name, value]) => [name, hashValue(value)]))
        };
    }

    return {
        key: op.key,
        slug: op.slug,
        operationId: op.operationId,
        method: op.method,
        path: op.path,
        summary: op.summary,
        deprecated: !!operation.deprecated,
        parameters,
        requestBody,
        responses,
        descriptionsHash: hashValue(collectDescriptions(operation))
    };
}

export function buildDocsSnapshot(spec, slug) {
    const operations = {};
    for (const op of listOperations(spec, slug)) {
        operations[op.key] = normalizeOperation(spec, op);
    }
    return {
        slug,
        title: spec.info?.title || slug,
        version: spec.info?.version || null,
        servers: (spec.servers || []).map(server => server.url).sort(),
        operations
    };
}

function shellQuote(value) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function exampleKeySuffix(name) {
    return name === 'default' ? '' : `_${name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}`;
}

// Converts one operation into the `extractedData` structure returned by the
// legacy DOM scraper, so testAllSnippets keeps working for both sources.
export function operationToExtractedData(spec, op, docsUrl) {
    const { operation } = op;
    let resolvedPath = op.path;
    const unresolvedPathParams = [];
    const pathParameters = {};
    for (const parameter of op.parameters.filter(p => p.in === 'path')) {
        const example = parameterExample(parameter);
        pathParameters[parameter.name] = example ?? null;
        if (example === undefined || example === null || example === '') {
            unresolvedPathParams.push(parameter.name);
        } else {
            resolvedPath = resolvedPath.replace(`{${parameter.name}}`, encodeURIComponent(String(example)));
        }
    }
    const url = `${sandboxServer(spec)}${resolvedPath}`;

    const headers = {};
    for (const parameter of op.parameters.filter(p => p.in === 'header')) {
        if (/^authorization$/i.test(parameter.name)) continue;
        const example = parameterExample(parameter);
        if (example !== undefined && example !== null) headers[parameter.name] = String(example);
    }

    const requestMedia = jsonContent(spec, operation.requestBody);
    const bodies = namedExamples(spec, requestMedia);
    const exampleEntries = Object.keys(bodies).length > 0 ? Object.entries(bodies) : [['default', null]];

    const requestExamples = {};
    const codeSnippets = { _labels: {} };
    for (const [name, body] of exampleEntries) {
        requestExamples[name] = { method: op.method, url, headers, body };
        const suffix = exampleKeySuffix(name);
        codeSnippets[`json_url___query${suffix}`] = url;
        codeSnippets._labels[`json_url___query${suffix}`] = 'URL & QUERY';
        codeSnippets[`json_headers${suffix}`] = JSON.stringify({ Authorization: 'Bearer {{access_token}}', ...headers }, null, 4);
        codeSnippets._labels[`json_headers${suffix}`] = 'HEADERS';
        if (body !== null) {
            codeSnippets[`json_body${suffix}`] = JSON.stringify(body, null, 4);
            codeSnippets._labels[`json_body${suffix}`] = 'BODY';
        }
        const curl = [`curl --request ${op.method} ${shellQuote(url)}`,
            `  --header ${shellQuote('Authorization: Bearer {{access_token}}')}`,
            ...Object.entries(headers).map(([key, value]) => `  --header ${shellQuote(`${key}: ${value}`)}`),
            ...(body !== null ? [`  --data ${shellQuote(JSON.stringify(body))}`] : [])
        ].join(' \\\n');
        codeSnippets[`curl${suffix}`] = curl;
        codeSnippets._labels[`curl${suffix}`] = 'CURL';
    }

    const documentedStatusCodes = Object.keys(operation.responses || {}).filter(code => /^\d{3}$/.test(code)).sort();
    const documentedStatusCodeDescriptions = {};
    const documentedErrorCodesByStatus = {};
    const documentedResponseFields = {};
    for (const code of documentedStatusCodes) {
        const response = resolveRef(spec, operation.responses[code]);
        const media = jsonContent(spec, response);
        documentedStatusCodeDescriptions[code] = `${code} ${response?.description || ''}`.trim();
        const errorCodes = responseErrorCodes(spec, media);
        if (errorCodes.length > 0) documentedErrorCodesByStatus[code] = errorCodes;
        const schema = resolveRef(spec, media?.schema);
        if (schema?.properties) documentedResponseFields[code] = Object.keys(schema.properties).sort();
    }

    const firstExample = requestExamples[exampleEntries[0][0]];
    return {
        source: 'openapi',
        docsUrl,
        operationKey: op.key,
        operationId: op.operationId,
        summary: op.summary,
        method: op.method,
        url,
        path: op.path,
        hasPathParams: op.path.includes('{'),
        unresolvedPathParams,
        pathParameters,
        queryParameters: op.parameters.filter(parameter => parameter.in === 'query').map(parameter => parameter.name),
        headers,
        body: firstExample.body,
        requestExamples,
        responseExamples: {},
        documentedStatusCodes,
        documentedStatusCodeDescriptions,
        documentedErrorCodesByStatus,
        documentedResponseFields,
        codeSnippets,
        availableLanguages: ['json', 'curl'],
        examples: Object.keys(requestExamples),
        extractedDocumentation: { title: spec.info?.title, description: operation.description || '' }
    };
}
