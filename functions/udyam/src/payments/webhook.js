import { createHmac, timingSafeEqual } from 'node:crypto';
import { confirmPaidOrder } from './sync.js';
import { logEvent } from '../server/log.js';

const ORDER_ID = /^pcred_pay_[a-z0-9]{16}$/;
const MAX_WEBHOOK_BYTES = 64 * 1024;
/** Webhooks signed longer ago than this are refused, so an old copy cannot be replayed. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Cashfree signs each webhook: base64(HMAC-SHA256(timestamp + raw body)) with the PG client
 * secret, sent in x-webhook-signature with the timestamp in x-webhook-timestamp.
 */
export function validWebhookSignature(rawBody, timestamp, signature, secret) {
    if (!rawBody || !timestamp || !signature || !secret)
        return false;
    const expected = createHmac('sha256', secret).update(timestamp + rawBody).digest('base64');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(signature));
    return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Cashfree calls this when a payment succeeds. The order is then checked with Cashfree's API
 * (not taken from the webhook body) and marked paid, so the CMS shows it even when the customer
 * never comes back to the site.
 */
export async function handleCashfreeWebhook(req, deps) {
    const reply = (status, body) => ({ status, headers: { 'Cache-Control': 'no-store' }, body });
    if (req.method !== 'POST')
        return reply(405, { ok: false });
    const rawBody = req.rawBody ?? '';
    if (!rawBody || Buffer.byteLength(rawBody, 'utf8') > MAX_WEBHOOK_BYTES)
        return reply(400, { ok: false });
    let pg;
    try {
        pg = deps.loadPgConfig();
    }
    catch {
        pg = null;
    }
    if (!pg?.clientId || !pg?.clientSecret) {
        logEvent('error', 'udyam_pay', { outcome: 'error', reason: 'webhook_config_missing' });
        return reply(503, { ok: false });
    }
    const timestamp = req.headers.get('x-webhook-timestamp') ?? '';
    const signature = req.headers.get('x-webhook-signature') ?? '';
    if (!validWebhookSignature(rawBody, timestamp, signature, pg.clientSecret)) {
        logEvent('warn', 'udyam_pay', { outcome: 'rejected', reason: 'webhook_bad_signature' });
        return reply(401, { ok: false });
    }
    // Cashfree sends milliseconds; seconds are accepted too
    const stamp = Number(timestamp);
    const signedAt = stamp < 1e12 ? stamp * 1000 : stamp;
    const now = deps.now?.() ?? Date.now();
    if (Number.isFinite(signedAt) && Math.abs(now - signedAt) > MAX_AGE_MS) {
        logEvent('warn', 'udyam_pay', { outcome: 'rejected', reason: 'webhook_too_old' });
        return reply(401, { ok: false });
    }
    let event;
    try {
        event = JSON.parse(rawBody);
    }
    catch {
        return reply(400, { ok: false });
    }
    const orderId = event?.data?.order?.order_id;
    const status = event?.data?.payment?.payment_status;
    // Other events (failed, dropped, refunds) and other orders are acknowledged and ignored
    if (status !== 'SUCCESS' || typeof orderId !== 'string' || !ORDER_ID.test(orderId))
        return reply(200, { ok: true, ignored: true });
    let saved = null;
    try {
        saved = await deps.findOrder(orderId);
    }
    catch {
        saved = null;
    }
    if (saved?.status === 'paid' || saved?.status === 'free')
        return reply(200, { ok: true, already: true });
    const outcome = await confirmPaidOrder({
        pg,
        markPaid: deps.markOrderPaid,
        redeemCoupon: deps.redeemCoupon,
        fetchImpl: deps.fetchImpl,
        source: 'cashfree_webhook',
    }, orderId);
    // A failure asks Cashfree to send the webhook again later
    if (outcome === 'failed')
        return reply(503, { ok: false });
    return reply(200, { ok: true, outcome });
}
