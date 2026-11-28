import { readPaymentOrder } from './gateway.js';
import { cleanCouponCode } from './coupon.js';
import { logEvent } from '../server/log.js';

/** Pending orders older than this are no longer checked with Cashfree. */
export const SYNC_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Newer orders are left to Cashfree's webhook and the customer's return to the site. */
export const SYNC_MIN_AGE_MS = 5 * 60 * 1000;

/**
 * Asks Cashfree about one order and, when it is paid, marks it paid in the database (with the
 * amount Cashfree received and any coupon used). Cashfree's answer is the source of truth, so a
 * webhook or a scheduled check can only mark an order paid that Cashfree itself reports as paid.
 * Returns 'paid', 'unpaid', 'missing' (Cashfree has no such order) or 'failed'.
 * deps: { pg, markPaid(id, fields), redeemCoupon?(code, id, amount), fetchImpl?, source }
 */
export async function confirmPaidOrder(deps, id) {
    const result = await readPaymentOrder(deps.pg, id, deps.fetchImpl);
    if (!result.ok)
        return result.httpStatus === 404 ? 'missing' : 'failed';
    if (!result.paid)
        return 'unpaid';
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
        await deps.markPaid(id, {
            status: 'paid',
            amount_paid: Number.isFinite(amount) ? amount : 0,
            synced_from_cashfree: true,
            confirmed_by: deps.source,
            ...(coupon ? { coupon } : {}),
        });
        logEvent('info', 'udyam_pay', { outcome: 'confirmed_paid', order_id: id, source: deps.source });
        return 'paid';
    }
    catch (e) {
        logEvent('error', 'udyam_pay', { outcome: 'error', reason: 'confirm_save_failed', order_id: id, detail: e instanceof Error ? e.name : 'unknown' });
        return 'failed';
    }
}

/**
 * A customer may pay and never come back to the site (tab closed, redirect failed), and a
 * webhook can be missed. This asks Cashfree about each pending order and marks the paid ones,
 * so the CMS Reports list matches Cashfree.
 * deps: { pg, listPending(sinceMs) -> [{ id, order }], markPaid, redeemCoupon?, fetchImpl?, now? }
 */
export async function syncPendingOrders(deps) {
    const now = deps.now?.() ?? Date.now();
    const pending = (await deps.listPending(now - SYNC_WINDOW_MS))
        .filter(({ order }) => !(Number(order?.created_at) > now - SYNC_MIN_AGE_MS));
    let paid = 0;
    let failed = 0;
    for (const { id } of pending) {
        const outcome = await confirmPaidOrder({ ...deps, source: 'cashfree_check' }, id);
        if (outcome === 'paid')
            paid += 1;
        else if (outcome === 'failed')
            failed += 1;
    }
    return { checked: pending.length, paid, failed };
}
