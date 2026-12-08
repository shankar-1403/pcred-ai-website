import { createHash, randomBytes } from 'node:crypto';
import { CERTIFICATE_PRICE_INR, isReportPrice, withGst } from './price.js';
import { cleanEmail, cleanName } from '../leads/store.js';
import { openRecord, sealHash, sealTagMatches } from './seal.js';
import { createPaymentOrder, readPaymentOrder } from './gateway.js';
import { COUPON_CODE, MIN_PAYABLE_INR, applyCoupon, cleanCouponCode } from './coupon.js';
import { RateLimiter } from '../server/rate-limit.js';
import { allowedOriginList, clientIp, isAllowedOrigin } from '../server/request.js';
import { logEvent } from '../server/log.js';
import { REPORT_CONTENT, metaContext, sendMetaEvents } from '../meta/capi.js';

export const MAX_PAY_BODY_BYTES = 80_000;
const payLimiter = new RateLimiter(10, 40);
const PHONE = /^[6-9]\d{9}$/;
const PLACEHOLDER_PHONE = '9999999999';
const ORDER_ID = /^pcred_pay_[a-z0-9]{16}$/;

function corsHeaders(headers, allowed) {
    const origin = headers.get('origin');
    if (!origin || !allowedOriginList(allowed).includes(origin.toLowerCase().replace(/\/+$/, '')))
        return {};
    return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
    };
}

// Where Cashfree sends the visitor back after paying. Cashfree only accepts return URLs on
// whitelisted domains, so this is always one of the site's own addresses: never the function's
// own host (which local testing goes through) or anything a request claims.
// A visitor paying on pcred.ai comes back to pcred.ai: the unpaid preview is kept in that
// address's browser storage, so returning anywhere else would lose it.
export const SITE_URL = (process.env.UDYAM_SITE_URL || 'https://pcred.ai').replace(/\/+$/, '');
const SITE_ORIGINS = [SITE_URL, 'https://pcred.ai', 'https://www.pcred.ai', 'https://pcred-ai-website.web.app', 'https://pcred-ai-website.firebaseapp.com'];

function siteOrigin(headers) {
    const origin = (headers.get('origin') || '').trim().toLowerCase().replace(/\/+$/, '');
    const allowed = [...SITE_ORIGINS, ...allowedOriginList(process.env.UDYAM_ALLOWED_ORIGINS ?? '')]
        .filter((o) => /^https:\/\//.test(o));
    return allowed.includes(origin) ? origin : SITE_URL;
}

function guard(req, deps) {
    const allowed = deps.allowedOrigins ?? process.env.UDYAM_ALLOWED_ORIGINS ?? '';
    const cors = corsHeaders(req.headers, allowed);
    const reply = (status, body, extra = {}) => ({
        status,
        headers: { 'Cache-Control': 'no-store', ...cors, ...extra },
        body,
    });
    const failure = (code, message, status, extra = {}) => reply(status, { ok: false, error: { code, message } }, extra.headers);
    if (req.method === 'OPTIONS')
        return { done: reply(Object.keys(cors).length ? 204 : 403, null) };
    if (req.method !== 'POST')
        return { done: failure('BAD_REQUEST', 'Use POST.', 405, { headers: { Allow: 'POST' } }) };
    if (!isAllowedOrigin(req.headers, allowed))
        return { done: failure('FORBIDDEN', 'This request is not allowed.', 403) };
    if (!(req.headers.get('content-type') ?? '').toLowerCase().includes('application/json'))
        return { done: failure('BAD_REQUEST', 'Send the request as JSON.', 415) };
    if (Buffer.byteLength(req.rawBody ?? '', 'utf8') > MAX_PAY_BODY_BYTES)
        return { done: failure('BAD_REQUEST', 'The request is too large.', 413) };
    let body;
    try {
        body = JSON.parse(req.rawBody);
    }
    catch {
        return { done: failure('BAD_REQUEST', 'Send the request as JSON.', 400) };
    }
    if (typeof body !== 'object' || body === null)
        return { done: failure('BAD_REQUEST', 'Send the request as JSON.', 400) };
    const limit = (deps.limiter ?? payLimiter).check(clientIp(req.headers));
    if (!limit.allowed)
        return { done: failure('RATE_LIMITED', 'Too many payment requests right now. Please wait a minute and try again.', 429, { headers: { 'Retry-After': String(limit.retryAfterSeconds) } }) };
    return { reply, failure, body };
}

function loadPg(deps, failure) {
    let pg;
    let sealSecret;
    try {
        pg = deps.loadPgConfig();
        sealSecret = deps.loadSealSecret();
    }
    catch (e) {
        logEvent('error', 'udyam_pay', { outcome: 'error', reason: 'config_missing', detail: e instanceof Error ? e.name : 'unknown' });
        return { error: failure('SERVICE_UNAVAILABLE', 'Payment is temporarily unavailable. Please try again later.', 503) };
    }
    if (!pg?.clientId || !pg?.clientSecret || !sealSecret) {
        logEvent('error', 'udyam_pay', { outcome: 'error', reason: 'config_missing' });
        return { error: failure('SERVICE_UNAVAILABLE', 'Payment is temporarily unavailable. Please try again later.', 503) };
    }
    return { pg, sealSecret };
}

/** What the CMS's Reports list shows for one order: who, which business, the price and any coupon. */
export function orderDocument(record, price, contact = {}) {
    const phone = typeof contact.phone === 'string' ? contact.phone.replace(/\s+/g, '') : '';
    const str = (v) => (typeof v === 'string' ? v : '');
    return {
        source: price === CERTIFICATE_PRICE_INR ? 'certificate' : 'udyam_number',
        name: cleanName(contact.name),
        email: cleanEmail(contact.email),
        phone: PHONE.test(phone) ? phone : '',
        udyam_number: str(record?.udyam_number),
        enterprise_name: str(record?.enterprise_name),
        price,
    };
}

/** Saves or updates the order record. A database error never blocks the visitor's payment or report. */
async function recordOrder(action, orderId, data) {
    if (typeof action !== 'function')
        return;
    try {
        await action(orderId, data);
    }
    catch (e) {
        logEvent('error', 'udyam_pay', { outcome: 'error', reason: 'order_save_failed', order_id: orderId, detail: e instanceof Error ? e.name : 'unknown' });
    }
}

function newOrderId() {
    return `pcred_pay_${randomBytes(8).toString('hex')}`;
}

/** The price for this seal after the coupon in the request, if any. */
async function priceWithCoupon(body, amount, deps, failure) {
    const code = cleanCouponCode(body.coupon);
    if (!code)
        return { amount, discount: 0, code: '' };
    if (!COUPON_CODE.test(code))
        return { error: failure('INVALID_COUPON', 'This coupon code is not valid.', 400) };
    let coupon;
    try {
        coupon = await deps.findCoupon(code);
    }
    catch (e) {
        logEvent('error', 'udyam_pay', { outcome: 'error', reason: 'coupon_lookup_failed', detail: e instanceof Error ? e.name : 'unknown' });
        return { error: failure('SERVICE_UNAVAILABLE', 'The coupon could not be checked. Please try again.', 503) };
    }
    const applied = applyCoupon(coupon, { amount, now: deps.now?.() ?? Date.now() });
    if (!applied.ok)
        return { error: failure('INVALID_COUPON', applied.message, 400) };
    return { amount: applied.amount, discount: applied.discount, code };
}

/** Checks a coupon against the sealed price, so the page can show the new price before paying. */
export async function handleCouponRequest(req, deps) {
    const gated = guard(req, deps);
    if (gated.done)
        return gated.done;
    const { reply, failure, body } = gated;
    const loaded = loadPg(deps, failure);
    if (loaded.error)
        return loaded.error;
    const opened = openRecord(typeof body.sealed === 'string' ? body.sealed : '', loaded.sealSecret, deps.now?.() ?? Date.now());
    if (!opened.ok || !isReportPrice(opened.amount))
        return failure(opened.reason === 'expired' ? 'PREVIEW_EXPIRED' : 'BAD_REQUEST', 'Start again, then pay.', 400);
    if (!cleanCouponCode(body.coupon))
        return failure('INVALID_COUPON', 'Enter a coupon code.', 400);
    const priced = await priceWithCoupon(body, opened.amount, deps, failure);
    if (priced.error)
        return priced.error;
    const due = withGst(priced.amount);
    return reply(200, { ok: true, coupon: priced.code, price: { amount: priced.amount, original: opened.amount, discount: priced.discount, gst: due.gst, total: due.total, currency: 'INR' } });
}

export async function handleCheckoutRequest(req, deps) {
    const gated = guard(req, deps);
    if (gated.done)
        return gated.done;
    const { reply, failure, body } = gated;
    // The page sends the mobile from the contact step when it has one. Payment no longer asks for
    // it, and Cashfree needs some customer phone on the order, so a placeholder stands in.
    const entered = typeof body.phone === 'string' ? body.phone.replace(/\s+/g, '') : '';
    const phone = PHONE.test(entered) ? entered : PLACEHOLDER_PHONE;
    const sealed = typeof body.sealed === 'string' ? body.sealed : '';
    const loaded = loadPg(deps, failure);
    if (loaded.error)
        return loaded.error;
    const opened = openRecord(sealed, loaded.sealSecret, deps.now?.() ?? Date.now());
    if (!opened.ok) {
        return failure(opened.reason === 'expired' ? 'PREVIEW_EXPIRED' : 'BAD_REQUEST', opened.reason === 'expired'
            ? 'This preview expired. Start again, then pay.'
            : 'Start again, then pay.', 400);
    }
    if (!isReportPrice(opened.amount))
        return failure('BAD_REQUEST', 'Start again, then pay.', 400);
    const priced = await priceWithCoupon(body, opened.amount, deps, failure);
    if (priced.error)
        return priced.error;
    const orderId = newOrderId();
    if (priced.amount === 0) {
        // A 100% coupon: nothing to pay, so the report opens now. The use is counted first, so a
        // limited coupon cannot be reused while the count fails to save.
        try {
            await deps.redeemCoupon(priced.code, orderId, 0);
        }
        catch (e) {
            logEvent('error', 'udyam_pay', { outcome: 'error', reason: 'coupon_redeem_failed', order_id: orderId, detail: e instanceof Error ? e.name : 'unknown' });
            return failure('SERVICE_UNAVAILABLE', 'The coupon could not be applied. Please try again.', 503);
        }
        await recordOrder(deps.saveOrder, orderId, {
            ...orderDocument(opened.record, opened.amount, { ...body, phone: entered }),
            status: 'free', coupon: priced.code, discount: priced.discount, total: 0, amount_paid: 0,
        });
        logEvent('info', 'udyam_pay', { outcome: 'unlocked_free', order_id: orderId, coupon: priced.code });
        return reply(200, { ok: true, free: true, data: opened.record, price: { amount: 0, currency: 'INR' } });
    }
    // The price (after any coupon) is before GST: Cashfree charges it with 18% GST added
    const due = withGst(priced.amount);
    const created = await createPaymentOrder(loaded.pg, {
        orderId,
        amount: due.total,
        phone,
        customerId: `cust_${createHash('sha256').update(phone).digest('hex').slice(0, 12)}`,
        returnUrl: `${siteOrigin(req.headers)}/report?order_id={order_id}`,
        notifyUrl: `${SITE_URL}/api/udyam/cashfree-webhook`,
        sealTag: sealHash(sealed),
        coupon: priced.code,
    }, deps.fetchImpl);
    if (!created.ok) {
        logEvent('error', 'udyam_pay', { outcome: 'error', reason: 'order_rejected', cf_http: created.httpStatus, cf_code: created.code, cf_message: created.message });
        // Cashfree's reason (it never contains keys) makes a setup problem visible on the page
        const reason = `${created.code}: ${created.message}`.replace(/\s+/g, ' ').slice(0, 160);
        return failure('SERVICE_UNAVAILABLE', `Payment could not be started. Please try again later. (Cashfree ${reason})`, created.httpStatus === 504 ? 504 : 503);
    }
    await recordOrder(deps.saveOrder, orderId, {
        ...orderDocument(opened.record, opened.amount, { ...body, phone: entered }),
        status: 'pending', coupon: priced.code, discount: priced.discount, total: due.total,
    });
    logEvent('info', 'udyam_pay', { outcome: 'order_created', order_id: orderId, ...(priced.code ? { coupon: priced.code } : {}) });
    // Meta InitiateCheckout; the browser Pixel sends the same event with event_id ic_<order id>
    await sendMetaEvents(deps, req.headers, [{
        name: 'InitiateCheckout',
        eventId: `ic_${orderId}`,
        ctx: metaContext(body, req.headers),
        user: { name: body.name, email: body.email, phone: entered },
        custom: { ...REPORT_CONTENT, value: due.total, currency: 'INR', num_items: 1 },
    }]);
    return reply(200, { ok: true, order_id: orderId, payment_session_id: created.paymentSessionId, price: { amount: due.total, base: priced.amount, gst: due.gst, currency: 'INR' } });
}

export async function handleUnlockRequest(req, deps) {
    const gated = guard(req, deps);
    if (gated.done)
        return gated.done;
    const { reply, failure, body } = gated;
    const orderId = typeof body.order_id === 'string' ? body.order_id : '';
    if (!ORDER_ID.test(orderId))
        return failure('BAD_REQUEST', 'Payment reference is missing. Please try the payment again.', 400);
    const sealed = typeof body.sealed === 'string' ? body.sealed : '';
    const loaded = loadPg(deps, failure);
    if (loaded.error)
        return loaded.error;
    const opened = openRecord(sealed, loaded.sealSecret, deps.now?.() ?? Date.now());
    if (!opened.ok) {
        return failure(opened.reason === 'expired' ? 'PREVIEW_EXPIRED' : 'BAD_REQUEST', opened.reason === 'expired'
            ? 'This preview expired. Start again. If you were charged, use the same browser to open the payment return link.'
            : 'Start again, then pay.', 400);
    }
    const payment = await readPaymentOrder(loaded.pg, orderId, deps.fetchImpl);
    if (!payment.ok) {
        logEvent('error', 'udyam_pay', { outcome: 'error', reason: 'order_lookup_failed', order_id: orderId, cf_code: payment.code });
        return failure('SERVICE_UNAVAILABLE', 'Payment could not be confirmed. Please try again in a moment.', payment.httpStatus === 504 ? 504 : 503);
    }
    const tags = payment.order?.order_tags;
    const tag = tags && typeof tags === 'object' ? tags.seal : '';
    const amount = Number(payment.order?.order_amount);
    const currency = payment.order?.order_currency;
    // Only this server creates orders (with the secret keys), so a coupon tag means it priced the
    // order lower itself: the amount may then be anything from ₹1 plus GST up to the full price with GST.
    const coupon = tags && typeof tags === 'object' ? cleanCouponCode(tags.coupon) : '';
    const full = withGst(opened.amount).total;
    const amountOk = Math.abs(amount - full) <= 0.001
        || (COUPON_CODE.test(coupon) && amount >= withGst(MIN_PAYABLE_INR).total - 0.001 && amount < full);
    if (!sealTagMatches(sealed, tag) || currency !== 'INR' || !isReportPrice(opened.amount) || !amountOk) {
        logEvent('warn', 'udyam_pay', { outcome: 'rejected', reason: 'order_mismatch', order_id: orderId });
        return failure('BAD_REQUEST', 'This payment does not match the fetched record. Please pay again.', 400);
    }
    if (!payment.paid) {
        logEvent('info', 'udyam_pay', { outcome: 'unpaid', order_id: orderId, order_status: payment.order?.order_status ?? '' });
        return failure('PAYMENT_PENDING', 'Payment is not complete yet. Finish the payment to view the report.', 402);
    }
    if (coupon && typeof deps.redeemCoupon === 'function') {
        try {
            await deps.redeemCoupon(coupon, orderId, amount);
        }
        catch (e) {
            // The visitor paid: open the report even if the usage count could not be saved
            logEvent('error', 'udyam_pay', { outcome: 'error', reason: 'coupon_redeem_failed', order_id: orderId, detail: e instanceof Error ? e.name : 'unknown' });
        }
    }
    // Read before marking paid, so Meta gets the Purchase once even if this is called again
    let saved = null;
    if (typeof deps.findOrder === 'function') {
        try {
            saved = await deps.findOrder(orderId);
        }
        catch {
            saved = null;
        }
    }
    // Business and price again, so the row is complete even if saving it at checkout failed
    const { name: _n, email: _e, phone: _p, ...business } = orderDocument(opened.record, opened.amount);
    await recordOrder(deps.markOrderPaid, orderId, { ...business, status: 'paid', amount_paid: amount, purchase_tracked: true, ...(coupon ? { coupon } : {}) });
    logEvent('info', 'udyam_pay', { outcome: 'unlocked', order_id: orderId });
    // Cashfree's webhook or check may have marked the order paid first; Meta still gets the Purchase once
    const tracked = saved?.purchase_tracked === true || (saved?.status === 'paid' && saved?.synced_from_cashfree !== true);
    if (!tracked) {
        // Meta AddPaymentInfo + Purchase; the browser Pixel uses the same event ids
        const ctx = metaContext(body, req.headers);
        const user = { name: saved?.name, email: saved?.email, phone: saved?.phone || payment.order?.customer_details?.customer_phone };
        const custom = { ...REPORT_CONTENT, value: amount, currency: 'INR', num_items: 1 };
        await sendMetaEvents(deps, req.headers, [
            { name: 'AddPaymentInfo', eventId: `api_${orderId}`, ctx, user, custom },
            { name: 'Purchase', eventId: `purchase_${orderId}`, ctx, user, custom: { ...custom, order_id: orderId } },
        ]);
    }
    return reply(200, { ok: true, data: opened.record, payment: { order_id: orderId, amount, currency: 'INR' } });
}
