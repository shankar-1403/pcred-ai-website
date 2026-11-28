import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { handleCashfreeWebhook, validWebhookSignature } from '../src/payments/webhook.js';
import { apiRoute } from '../src/server/route.js';

const SECRET = 'pg-secret';
const NOW = 1_800_000_000_000;
const ORDER = 'pcred_pay_0123456789abcdef';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

function webhook(payload, { secret = SECRET, timestamp = String(NOW) } = {}) {
    const rawBody = JSON.stringify(payload);
    const signature = createHmac('sha256', secret).update(timestamp + rawBody).digest('base64');
    return { method: 'POST', path: '/api/udyam/cashfree-webhook', rawBody, headers: new Headers({ 'x-webhook-timestamp': timestamp, 'x-webhook-signature': signature, 'content-type': 'application/json' }) };
}
const success = (orderId = ORDER) => ({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: orderId, order_amount: 1 }, payment: { payment_status: 'SUCCESS' } } });

function makeDeps(over = {}) {
    const marked = [];
    return {
        marked,
        now: () => NOW,
        loadPgConfig: () => ({ clientId: 'id', clientSecret: SECRET }),
        findOrder: async () => ({ status: 'pending' }),
        markOrderPaid: async (id, fields) => { marked.push([id, fields]); },
        fetchImpl: async () => json({ order_status: 'PAID', order_amount: 699, order_tags: {} }),
        ...over,
    };
}

describe('Cashfree webhook', () => {
    it('routes the webhook path', () => {
        expect(apiRoute({ path: '/api/udyam/cashfree-webhook' })).toBe('webhook');
    });

    it('marks the order paid with the amount Cashfree reports, not the webhook body', async () => {
        const deps = makeDeps();
        const res = await handleCashfreeWebhook(webhook(success()), deps);
        expect(res.status).toBe(200);
        expect(deps.marked).toEqual([[ORDER, { status: 'paid', amount_paid: 699, synced_from_cashfree: true, confirmed_by: 'cashfree_webhook' }]]);
    });

    it('refuses a wrong signature and an old timestamp', async () => {
        const deps = makeDeps();
        expect((await handleCashfreeWebhook(webhook(success(), { secret: 'wrong' }), deps)).status).toBe(401);
        expect((await handleCashfreeWebhook(webhook(success(), { timestamp: String(NOW - 2 * 86_400_000) }), deps)).status).toBe(401);
        expect(validWebhookSignature('', '1', 'x', SECRET)).toBe(false);
        expect(deps.marked).toEqual([]);
    });

    it('does not mark an order Cashfree says is unpaid, and ignores other events', async () => {
        const deps = makeDeps({ fetchImpl: async (url) => (url.endsWith('/payments') ? json([]) : json({ order_status: 'ACTIVE', order_amount: 699 })) });
        expect((await handleCashfreeWebhook(webhook(success()), deps)).body.outcome).toBe('unpaid');
        const failed = { type: 'PAYMENT_FAILED_WEBHOOK', data: { order: { order_id: ORDER }, payment: { payment_status: 'FAILED' } } };
        expect((await handleCashfreeWebhook(webhook(failed), deps)).body.ignored).toBe(true);
        expect((await handleCashfreeWebhook(webhook(success('someone_else')), deps)).body.ignored).toBe(true);
        expect(deps.marked).toEqual([]);
    });

    it('leaves an already paid order alone', async () => {
        const deps = makeDeps({ findOrder: async () => ({ status: 'paid' }) });
        expect((await handleCashfreeWebhook(webhook(success()), deps)).body.already).toBe(true);
        expect(deps.marked).toEqual([]);
    });
});
