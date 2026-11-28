import { onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import { handleVerifyRequest } from './src/handler.js';
import { handleCheckoutRequest, handleCouponRequest, handleUnlockRequest } from './src/payments/handler.js';
import { realtimeCouponLookup, realtimeCouponRedemption } from './src/payments/coupon.js';
import { syncPendingOrders } from './src/payments/sync.js';
import { handleCashfreeWebhook } from './src/payments/webhook.js';
import { handleCertificateRequest, handleEnquiryRequest, handleLeadRequest, handleOtpSendRequest, handleOtpVerifyRequest } from './src/intake/handler.js';
import { readCashfreeConfig } from './src/cashfree/config.js';
import { apiRoute } from './src/server/route.js';
import { logEvent } from './src/server/log.js';
import { deactivateExpiredLeads, realtimeEnquiryStore, realtimeOrderStore, realtimeLeadLookup, realtimeLeadStore } from './src/leads/store.js';
// Firebase Hosting rewrites POST /api/udyam/verify to this function (see firebase.json).
// Keep REGION in sync with the rewrite's "region".
const REGION = 'asia-south1';
// Cashfree Secure ID (Verification Suite, production) credentials from PCRED VENTURE PRIVATE LIMITED's
// own Cashfree account, stored in Google Secret Manager:
//   firebase functions:secrets:set CASHFREE_CLIENT_ID
//   firebase functions:secrets:set CASHFREE_CLIENT_SECRET
//   firebase functions:secrets:set CASHFREE_PUBLIC_KEY --data-file cashfree_public_key.pem
const CASHFREE_CLIENT_ID = defineSecret('CASHFREE_CLIENT_ID');
const CASHFREE_CLIENT_SECRET = defineSecret('CASHFREE_CLIENT_SECRET');
const CASHFREE_PUBLIC_KEY = defineSecret('CASHFREE_PUBLIC_KEY');
// Payment Gateway keys from PCRED VENTURE PRIVATE LIMITED's own Cashfree account (Developers →
// API Keys, production). These are separate from the Verification Suite keys above.
const CASHFREE_PG_CLIENT_ID = defineSecret('CASHFREE_PG_CLIENT_ID');
const CASHFREE_PG_CLIENT_SECRET = defineSecret('CASHFREE_PG_CLIENT_SECRET');
// Fast2SMS Dev API key (https://www.fast2sms.com → Dev API). Used only to text the OTP.
//   firebase functions:secrets:set FAST2SMS_API_KEY
const FAST2SMS_API_KEY = defineSecret('FAST2SMS_API_KEY');
// Meta Conversions API access token (Events Manager → dataset → Settings → Conversions API).
//   firebase functions:secrets:set META_CAPI_TOKEN
const META_CAPI_TOKEN = defineSecret('META_CAPI_TOKEN');
const orderStore = realtimeOrderStore();
let config = null;
function loadConfig() {
    if (!config) {
        config = readCashfreeConfig({
            CASHFREE_CLIENT_ID: CASHFREE_CLIENT_ID.value(),
            CASHFREE_CLIENT_SECRET: CASHFREE_CLIENT_SECRET.value(),
            CASHFREE_PUBLIC_KEY: CASHFREE_PUBLIC_KEY.value(),
        });
    }
    return config;
}
function toHeaders(raw) {
    const h = new Headers();
    for (const [k, v] of Object.entries(raw)) {
        if (Array.isArray(v))
            v.forEach((x) => h.append(k, x));
        else if (typeof v === 'string')
            h.set(k, v);
    }
    return h;
}
function loadSealSecret() {
    return CASHFREE_CLIENT_SECRET.value();
}
function loadPgConfig() {
    return {
        clientId: CASHFREE_PG_CLIENT_ID.value().trim(),
        clientSecret: CASHFREE_PG_CLIENT_SECRET.value().trim(),
    };
}
function loadMetaConfig() {
    // META_TEST_EVENT_CODE (optional, in functions/.env) sends events to Events Manager → Test events
    return { token: META_CAPI_TOKEN.value(), testCode: (process.env.META_TEST_EVENT_CODE || '').trim() };
}
function loadSmsConfig() {
    return { apiKey: FAST2SMS_API_KEY.value().trim() };
}
export const udyamVerify = onRequest({
    region: REGION,
    secrets: [CASHFREE_CLIENT_ID, CASHFREE_CLIENT_SECRET, CASHFREE_PUBLIC_KEY, CASHFREE_PG_CLIENT_ID, CASHFREE_PG_CLIENT_SECRET, FAST2SMS_API_KEY, META_CAPI_TOKEN],
    timeoutSeconds: 30,
    memory: '256MiB',
    // Caps spend if someone hammers the endpoint; raise if you expect heavy traffic.
    maxInstances: 5,
    invoker: 'public',
    // Only needed if Cashfree 2FA is IP whitelisting instead of Public Key: route outbound
    // traffic through a VPC connector + Cloud NAT with a reserved static IP (see README).
    // vpcConnector: 'udyam-egress',
    // vpcConnectorEgressSettings: 'ALL_TRAFFIC',
}, async (req, res) => {
    const incoming = {
        method: req.method,
        path: req.path,
        url: req.url,
        originalUrl: req.originalUrl,
        headers: toHeaders(req.headers),
        rawBody: req.rawBody ? req.rawBody.toString('utf8') : '',
    };
    const deps = {
        loadConfig,
        loadSealSecret,
        loadPgConfig,
        loadSmsConfig,
        loadMetaConfig,
        saveLead: realtimeLeadStore(),
        findLead: realtimeLeadLookup(),
        saveEnquiry: realtimeEnquiryStore(),
        saveOrder: orderStore.save,
        markOrderPaid: orderStore.markPaid,
        findOrder: orderStore.find,
        findCoupon: realtimeCouponLookup(),
        redeemCoupon: realtimeCouponRedemption(),
    };
    const route = apiRoute(incoming);
    const result = route === 'webhook'
        ? await handleCashfreeWebhook(incoming, deps)
        : route === 'checkout'
        ? await handleCheckoutRequest(incoming, deps)
        : route === 'unlock'
            ? await handleUnlockRequest(incoming, deps)
            : route === 'coupon'
            ? await handleCouponRequest(incoming, deps)
            : route === 'otp-send'
                ? await handleOtpSendRequest(incoming, deps)
                : route === 'otp-verify'
                    ? await handleOtpVerifyRequest(incoming, deps)
                    : route === 'certificate'
                        ? await handleCertificateRequest(incoming, deps)
                        : route === 'lead'
                            ? await handleLeadRequest(incoming, deps)
                            : route === 'enquiry'
                            ? await handleEnquiryRequest(incoming, deps)
                            : await handleVerifyRequest(incoming, deps);
    res.status(result.status).set(result.headers);
    if (result.body === null)
        res.end();
    else
        res.json(result.body);
});

/** Turns off leads that are older than 90 days, so the next visit fetches again. */
export const deactivateLeads = onSchedule({
    schedule: 'every 24 hours',
    timeZone: 'Asia/Kolkata',
    region: REGION,
    timeoutSeconds: 300,
    memory: '256MiB',
}, async () => {
    const count = await deactivateExpiredLeads();
    logEvent('info', 'udyam_lead', { outcome: 'deactivated', count });
});

/** Marks orders paid when Cashfree has the payment but the customer never came back to the site. */
export const syncPaidOrders = onSchedule({
    schedule: 'every 10 minutes',
    timeZone: 'Asia/Kolkata',
    region: REGION,
    secrets: [CASHFREE_PG_CLIENT_ID, CASHFREE_PG_CLIENT_SECRET],
    timeoutSeconds: 120,
    memory: '256MiB',
}, async () => {
    const result = await syncPendingOrders({
        pg: loadPgConfig(),
        listPending: orderStore.listPending,
        markPaid: orderStore.markPaid,
        redeemCoupon: realtimeCouponRedemption(),
    });
    logEvent('info', 'udyam_pay', { outcome: 'sync_done', ...result });
});
