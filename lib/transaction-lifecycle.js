import { randomUUID } from 'crypto';

const SANDBOX_HOST = 'apis.sandbox.globalpay.com';
const CAPTURED_STATUSES = new Set(['CAPTURED', 'FUNDED']);
const NON_CAPTURED_STATUSES = new Set(['DECLINED', 'FAILED', 'REJECTED', 'REVERSED']);

function parseResponseBody(text) {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function responseStep(name, method, url, response, body, matched, note = null) {
    const permissionBlocked = response.status === 403 && String(body?.detailed_error_code) === '40212';
    return {
        name,
        method,
        url,
        statusCode: response.status,
        errorCode: body?.error_code || null,
        detailedErrorCode: body?.detailed_error_code || null,
        transactionId: body?.id || null,
        type: body?.type || null,
        status: body?.status || null,
        matched,
        note,
        ...(permissionBlocked ? { blockedByPermissions: true } : {})
    };
}

function skippedStep(name, method, url, note) {
    return { name, method, url, statusCode: null, matched: null, skipped: true, note };
}

export async function runSandboxTransactionLifecycle({
    saleExample,
    tokenData,
    amount = '100',
    fetchImpl = fetch,
    timeoutMs = 30_000
}) {
    if (!/^[1-9]\d*$/.test(String(amount))) {
        throw new Error('Sandbox lifecycle amount must be a positive integer in minor currency units');
    }
    if (!tokenData?.token || !tokenData?.app_id) {
        throw new Error('A valid sandbox access token and app ID are required');
    }
    if (saleExample?.method !== 'POST' || !saleExample.url || !saleExample.body?.payment_method?.card?.number) {
        throw new Error('The documented CNP MOTO sale example is incomplete');
    }

    const saleUrl = new URL(saleExample.url);
    if (saleUrl.hostname !== SANDBOX_HOST || saleUrl.pathname.replace(/\/$/, '') !== '/ucp/transactions') {
        throw new Error('Payment lifecycle requests are restricted to the documented sandbox transactions endpoint');
    }

    const reference = `gpv-monitor-${randomUUID()}`;
    const saleBody = structuredClone(saleExample.body);
    saleBody.account_name = tokenData.scope?.accounts?.[0]?.name || saleBody.account_name;
    saleBody.type = 'SALE';
    saleBody.capture_mode = 'AUTO';
    saleBody.amount = String(amount);
    saleBody.reference = reference;
    if (saleBody.payment_method.authentication) delete saleBody.payment_method.authentication;

    const request = async (method, url, body) => {
        const headers = {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-GP-Version': '2021-03-22',
            Authorization: `Bearer ${tokenData.token}`,
            'X-GP-Api-Key': tokenData.app_id
        };
        for (const [name, value] of Object.entries(saleExample.headers || {})) {
            if (!['content-type', 'accept', 'x-gp-version', 'authorization', 'x-gp-api-key', 'x-gp-idempotency'].includes(name.toLowerCase())) {
                headers[name] = value;
            }
        }
        if (method === 'POST') headers['X-GP-Idempotency'] = randomUUID();

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetchImpl(url, {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: controller.signal
            });
            return {
                status: response.status,
                ok: response.ok,
                body: parseResponseBody(await response.text())
            };
        } catch (error) {
            return { status: null, ok: false, body: null, error: error.message };
        } finally {
            clearTimeout(timer);
        }
    };

    const saleResponse = await request('POST', saleUrl.toString(), saleBody);
    let saleId = saleResponse.body?.id;
    const saleStatus = String(saleResponse.body?.status || '').toUpperCase();
    const saleMatched = saleResponse.ok
        && !!saleId
        && (!saleResponse.body?.type || saleResponse.body.type.toUpperCase() === 'SALE')
        && CAPTURED_STATUSES.has(saleStatus);
    const sale = saleResponse.error
        ? { name: 'sale', method: 'POST', url: saleUrl.toString(), statusCode: null, matched: false, note: saleResponse.error }
        : responseStep(
            'sale',
            'POST',
            saleUrl.toString(),
            saleResponse,
            saleResponse.body,
            saleMatched,
            saleMatched ? null
                : saleResponse.status === 403 && String(saleResponse.body?.detailed_error_code) === '40212'
                    ? 'Sandbox app does not have permission to create transactions.'
                    : saleResponse.ok && !saleId
                        ? 'Successful sale response did not contain a transaction ID.'
                        : saleResponse.ok && !CAPTURED_STATUSES.has(saleStatus)
                            ? `Sale was not captured; sandbox returned status ${saleStatus || 'unknown'}.`
                            : null
        );

    if (sale.blockedByPermissions) {
        sale.skipped = true;
        const url = new URL(encodeURIComponent('transaction-id-not-created'), `${saleUrl.toString().replace(/\/?$/, '/')}`);
        return {
            reference,
            amount: saleBody.amount,
            currency: saleBody.currency,
            blockedByPermissions: true,
            steps: [sale, skippedStep('retrieve', 'GET', url.toString(), 'No sale was created.'), skippedStep('refund', 'POST', `${url.toString()}/refund`, 'No sale was created.')]
        };
    }

    let lookup = null;
    if (!saleId && (saleResponse.error || saleResponse.ok || saleResponse.status >= 500)) {
        const lookupUrl = new URL(saleUrl.toString());
        lookupUrl.searchParams.set('reference', reference);
        lookupUrl.searchParams.set('page_size', '5');
        const lookupResponse = await request('GET', lookupUrl.toString());
        const foundSale = (lookupResponse.body?.transactions || [])
            .find(transaction => transaction.reference === reference
                && transaction.type?.toUpperCase() === 'SALE'
                && transaction.id);
        saleId = foundSale?.id;
        lookup = lookupResponse.error
            ? { name: 'lookup', method: 'GET', url: lookupUrl.toString(), statusCode: null, matched: false, note: lookupResponse.error }
            : responseStep(
                'lookup',
                'GET',
                lookupUrl.toString(),
                lookupResponse,
                foundSale || lookupResponse.body,
                !!foundSale,
                foundSale ? 'Recovered the sale by its unique reference.' : 'No sale was found by its unique reference.'
            );
    }

    if (!saleId) {
        return {
            reference,
            amount: saleBody.amount,
            currency: saleBody.currency,
            blockedByPermissions: false,
            steps: [
                sale,
                ...(lookup ? [lookup] : []),
                skippedStep('retrieve', 'GET', saleUrl.toString(), 'No transaction ID was returned or recovered.'),
                skippedStep('refund', 'POST', saleUrl.toString(), 'No transaction ID was returned or recovered.')
            ]
        };
    }

    const transactionUrl = new URL(encodeURIComponent(saleId), `${saleUrl.toString().replace(/\/?$/, '/')}`);
    const retrieveResponse = await request('GET', transactionUrl.toString());
    const retrieveMatched = retrieveResponse.ok
        && retrieveResponse.body?.id === saleId
        && (!retrieveResponse.body?.type || retrieveResponse.body.type.toUpperCase() === 'SALE');
    const retrieve = retrieveResponse.error
        ? { name: 'retrieve', method: 'GET', url: transactionUrl.toString(), statusCode: null, matched: false, note: retrieveResponse.error }
        : responseStep(
            'retrieve',
            'GET',
            transactionUrl.toString(),
            retrieveResponse,
            retrieveResponse.body,
            retrieveMatched,
            retrieveMatched ? null : retrieveResponse.ok ? 'Response did not identify the created sale.' : null
        );

    const observedSaleStatus = String(retrieveResponse.body?.status || saleStatus).toUpperCase();
    let refund;
    const saleTypeMatches = !saleResponse.body?.type || saleResponse.body.type.toUpperCase() === 'SALE';
    const retrievedTypeMatches = !retrieveResponse.body?.type || retrieveResponse.body.type.toUpperCase() === 'SALE';
    if (CAPTURED_STATUSES.has(observedSaleStatus) && saleTypeMatches && retrievedTypeMatches) {
        const refundUrl = new URL(`${encodeURIComponent(saleId)}/refund`, `${saleUrl.toString().replace(/\/?$/, '/')}`);
        const refundResponse = await request('POST', refundUrl.toString(), {
            amount: saleBody.amount,
            reference: `${reference}-refund`
        });
        const refundMatched = refundResponse.ok
            && !!refundResponse.body?.id
            && (!refundResponse.body?.type || refundResponse.body.type.toUpperCase() === 'REFUND');
        refund = refundResponse.error
            ? { name: 'refund', method: 'POST', url: refundUrl.toString(), statusCode: null, matched: false, note: refundResponse.error }
            : responseStep(
                'refund',
                'POST',
                refundUrl.toString(),
                refundResponse,
                refundResponse.body,
                refundMatched,
                refundMatched ? null
                    : refundResponse.ok && !refundResponse.body?.id
                        ? 'Successful refund response did not contain a transaction ID.'
                        : null
            );
    } else {
        const refundUrl = new URL(`${encodeURIComponent(saleId)}/refund`, `${saleUrl.toString().replace(/\/?$/, '/')}`);
        refund = skippedStep('refund', 'POST', refundUrl.toString(), NON_CAPTURED_STATUSES.has(observedSaleStatus)
            ? `No refund was attempted because the sale status is ${observedSaleStatus}.`
            : `No refund was attempted because the sale was not confirmed captured (status: ${observedSaleStatus || 'unknown'}).`);
    }

    return {
        reference,
        amount: saleBody.amount,
        currency: saleBody.currency,
        blockedByPermissions: false,
        steps: [sale, ...(lookup ? [lookup] : []), retrieve, refund]
    };
}

export function lifecycleToLiveResult(lifecycle) {
    const exampleTests = {};
    for (const step of lifecycle.steps) {
        if (step.skipped) {
            exampleTests[step.name] = {
                statusCodeTests: {
                    skipped: {
                        scenario: `Sandbox transaction ${step.name}`,
                        expectedCode: '2xx',
                        actualCode: step.statusCode,
                        matched: null,
                        skipped: true,
                        blockedByPermissions: !!step.blockedByPermissions,
                        skipReason: step.note
                    }
                }
            };
            continue;
        }
        exampleTests[step.name] = {
            statusCodeTests: {
                [step.statusCode || 'error']: {
                    scenario: `Sandbox transaction ${step.name}`,
                    expectedCode: '2xx',
                    actualCode: step.statusCode,
                    matched: step.matched,
                    contentValidationNote: step.note || (step.errorCode ? `API error_code ${step.errorCode}` : null),
                    error: step.error,
                    blockedByPermissions: !!step.blockedByPermissions
                }
            }
        };
    }
    return {
        key: 'transactions#createSaleOrRefundTransaction',
        method: 'POST',
        path: '/transactions (sandbox sale → retrieve → refund)',
        testResults: { exampleTests }
    };
}
