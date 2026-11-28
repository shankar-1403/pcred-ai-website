import { describe, expect, it } from 'vitest';
import { syncPendingOrders } from '../src/payments/sync.js';

const NOW = 1_800_000_000_000;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

describe('syncPendingOrders', () => {
    it('marks orders Cashfree has as paid and leaves the rest pending', async () => {
        const orders = [
            { id: 'pcred_pay_paid000000000000', order: { status: 'pending', created_at: NOW - 3_600_000 } },
            { id: 'pcred_pay_unpaid0000000000', order: { status: 'pending', created_at: NOW - 3_600_000 } },
            { id: 'pcred_pay_missing000000000', order: { status: 'pending', created_at: NOW - 3_600_000 } },
            { id: 'pcred_pay_fresh00000000000', order: { status: 'pending', created_at: NOW - 60_000 } },
        ];
        const asked = [];
        const fetchImpl = async (url) => {
            asked.push(url);
            if (url.includes('pcred_pay_paid'))
                return json({ order_status: 'PAID', order_amount: 349, order_tags: { coupon: 'HALF' } });
            if (url.includes('pcred_pay_missing'))
                return json({ code: 'order_not_found' }, 404);
            return url.endsWith('/payments') ? json([{ payment_status: 'FAILED' }]) : json({ order_status: 'ACTIVE', order_amount: 699 });
        };
        const marked = [];
        const redeemed = [];
        const result = await syncPendingOrders({
            pg: { clientId: 'id', clientSecret: 'secret' },
            listPending: async () => orders,
            markPaid: async (id, fields) => { marked.push([id, fields]); },
            redeemCoupon: async (...args) => { redeemed.push(args); },
            fetchImpl,
            now: () => NOW,
        });
        expect(result).toEqual({ checked: 3, paid: 1, failed: 0 });
        expect(marked).toEqual([['pcred_pay_paid000000000000', { status: 'paid', amount_paid: 349, synced_from_cashfree: true, confirmed_by: 'cashfree_check', coupon: 'HALF' }]]);
        expect(redeemed).toEqual([['HALF', 'pcred_pay_paid000000000000', 349]]);
        expect(asked.some((u) => u.includes('pcred_pay_fresh'))).toBe(false);
    });
});
