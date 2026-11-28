import { readPaymentOrder } from './gateway.js';
import { cleanCouponCode } from './coupon.js';
import { logEvent } from '../server/log.js';

/** Pending orders older than this are no longer checked with Cashfree. */
export const SYNC_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Newer orders are left alone, so a customer coming back to the site marks their own order (and Meta gets the Purchase). */
export const SYNC_MIN_AGE_MS = 5 * 60 * 1000;

/**
 * A customer may pay and never come back to the site (tab closed, redirect failed), so the
 * order stays "pending" although Cashfree has the money. This asks Cashfree about each pending
 * order and marks the paid ones, so the CMS Reports list matches Cashfree.
 * deps: { pg, listPending(sinceMs) -> [{ id, order }], markPaid(id, fields), redeemCoupon?(code, id, amount), fetchImpl?, now? }
 */
export async function syncPendingOrders(deps) {
    const now = deps.now?.() ?? Date.now();
    const pending = (await deps.listPending(now - SYNC_WINDOW_MS))
        .filter(({ order }) => !(Number(order?.created_at) > now - SYNC_MIN_AGE_MS));
    let paid = 0;
    let failed = 0;
    for (const { id } of pending) {
        const result = await readPaymentOrder(deps.pg, id, deps.fetchImpl);
        if (!result.ok) {
            // 404: the order was never created at Cashfree (checkout failed); nothing to mark
            if (result.httpStatus !== 404)
                failed += 1;
            continue;
        }
        if (!result.paid)
            continue;
        const amount = Number(result.order?.order_amount);
        const tags = result.order?.order_tags;
        const coupon = tags && typeof tags === 'object' ? cleanCouponCode(tags.coupon) : '';
        if (coupon && typeof deps.redeemCoupon === 'function') {
            try {
                await deps.redeemCoupon(coupon, id, amount);
            }
            catch {
                // The payment is still recorded below
            }
        }
        try {
            await deps.markPaid(id, { status: 'paid', amount_paid: Number.isFinite(amount) ? amount : 0, synced_from_cashfree: true });
            paid += 1;
            logEvent('info', 'udyam_pay', { outcome: 'synced_paid', order_id: id });
        }
        catch (e) {
            failed += 1;
            logEvent('error', 'udyam_pay', { outcome: 'error', reason: 'sync_save_failed', order_id: id, detail: e instanceof Error ? e.name : 'unknown' });
        }
    }
    return { checked: pending.length, paid, failed };
}
