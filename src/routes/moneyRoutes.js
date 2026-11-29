/**
 * Money routes (Phase 4): Stripe Connect onboarding, payment intents, webhooks,
 * escrow, payouts, refunds, invoices.
 *
 * Mounted at /api/money. Money intake respects PAYMENTS_ENABLED + STRIPE keys:
 * disabled endpoints answer clean 503s.
 */
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const money = require('../services/moneyService');
const stripe = require('../services/stripeService');
const orders = require('../services/orderService');
const { RentalService } = require('../services/supabaseService');
const { auth, providerAuth, renterAuth } = require('../middleware/auth');
const { isUuid } = require('../middleware/validation');
const { isPaymentsEnabled, isProduction } = require('../config/env');

const stripeOff = (res) => res.status(503).json({ success: false, code: 'stripe_unavailable', message: 'Stripe is not configured on this deployment.' });

const depositLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 6,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || req.ip,
  skip: () => process.env.NODE_ENV === 'test',
  message: { success: false, code: 'deposit_rate_limited', message: 'Too many deposit attempts. Try again later.' }
});

const parseDepositAmount = (raw) => {
  const amount = Number(raw);
  const amountMinor = Math.round(amount * 100);
  if (!Number.isFinite(amount) || amount < 5 || amount > 500 || Math.abs(amount * 100 - amountMinor) > 1e-6) {
    return null;
  }
  return { amount: amountMinor / 100, amountMinor };
};

// Escrow and payouts are driven by the rental lifecycle (fund at start, settle
// at end, one weekly batch). A client-triggered version of those steps would
// bypass every rule we built (minimum, hold, dispute freeze, cap, refund cap),
// so the routes answer honestly instead of half-working.
const automatic = (res, what) => res.status(410).json({
  success: false,
  code: 'handled_automatically',
  message: `${what} is handled automatically by the platform and cannot be triggered by a client.`
});

// A rental is only visible to its two parties (and admins).
const loadRentalForCaller = async (req, res) => {
  const rental = await RentalService.findById(req.params.rentalId);
  if (!rental) { res.status(404).json({ success: false, code: 'not_found', message: 'Rental not found' }); return null; }
  const isParty = rental.renterId === req.user.id || rental.providerId === req.user.id;
  if (!isParty && req.user.role !== 'admin') {
    res.status(403).json({ success: false, code: 'forbidden', message: 'You are not part of this rental' });
    return null;
  }
  return rental;
};

const handleError = (error, res) => {
  if (error instanceof money.MoneyUnavailable) {
    return res.status(503).json({ success: false, code: error.code, message: error.message });
  }
  if (error instanceof money.MoneyError) {
    return res.status(error.status || 400).json({ success: false, code: error.code, message: error.message, ...(error.extra || {}) });
  }
  if (error && error.code === 'stripe_unavailable') {
    return stripeOff(res);
  }
  console.error('Money route error:', error);
  return res.status(500).json({ success: false, code: 'server_error', message: 'Server error' });
};

// ─── Stripe Connect (provider) ────────────────────────────────────────────────
router.get('/stripe-account', auth, providerAuth, async (req, res) => {
  try {
    const account = await money.getStripeAccount(req.user.id);
    res.json({ success: true, account, stripeConfigured: stripe.isStripeConfigured() });
  } catch (error) { handleError(error, res); }
});

router.post('/stripe-account/onboard', auth, providerAuth, async (req, res) => {
  try {
    if (!stripe.isStripeConfigured()) return stripeOff(res);
    const { country = 'US', refreshUrl, returnUrl } = req.body || {};
    const account = await money.ensureConnectAccount(req.user.id, req.user.email, country);
    const link = await stripe.createAccountLink({
      accountId: account.stripeAccountId,
      refreshUrl: refreshUrl || `${process.env.APP_URL || 'http://localhost:8080'}/provider/stripe/refresh`,
      returnUrl: returnUrl || `${process.env.APP_URL || 'http://localhost:8080'}/provider/stripe/return`
    });
    res.json({ success: true, account, onboardingUrl: link.url });
  } catch (error) { handleError(error, res); }
});

router.post('/stripe-account/refresh', auth, providerAuth, async (req, res) => {
  try {
    const account = await money.refreshConnectAccount(req.user.id);
    res.json({ success: true, account });
  } catch (error) { handleError(error, res); }
});

// ─── Wallet top-up (renter) ───────────────────────────────────────────────────
// Checkout creates a hosted Stripe page; only a signed webhook can credit the
// wallet. The client never supplies a trusted amount, user id or balance.
router.post('/deposits', auth, renterAuth, depositLimiter, async (req, res) => {
  try {
    if (!isPaymentsEnabled()) return res.status(503).json({ success: false, code: 'PAYMENTS_DISABLED', message: 'Payments are currently disabled on the platform.' });
    if (!stripe.isStripeConfigured()) return stripeOff(res);

    const parsed = parseDepositAmount(req.body?.amount);
    if (!parsed) {
      return res.status(400).json({ success: false, code: 'invalid_amount', message: 'Deposit must be between $5 and $500 with at most two decimals.' });
    }
    const requestId = req.body?.requestId === undefined || req.body?.requestId === null
      ? crypto.randomUUID()
      : String(req.body.requestId);
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(requestId)) {
      return res.status(400).json({ success: false, code: 'invalid_deposit_request', message: 'A valid deposit request id is required.' });
    }

    const appUrl = String(process.env.APP_URL || (isProduction ? 'https://veloxora-app.web.app' : 'http://localhost:8080')).replace(/\/+$/, '');
    const checkout = await money.createWalletCheckout({
      userId: req.user.id,
      email: req.user.email,
      amountMinor: parsed.amountMinor,
      requestId,
      successUrl: `${appUrl}/#/wallet/deposit?checkout=success&session_id={CHECKOUT_SESSION_ID}&deposit_id=${encodeURIComponent(requestId)}`,
      cancelUrl: `${appUrl}/#/wallet/deposit?checkout=cancelled&deposit_id=${encodeURIComponent(requestId)}`
    });
    res.status(201).json({ success: true, checkout });
  } catch (error) { handleError(error, res); }
});

// ─── Payment intent for an order (renter) ─────────────────────────────────────
// The amount is ALWAYS the server-computed order total; a client-supplied
// amount is only accepted when it matches, otherwise 409. Otherwise a renter
// could pay $0.01 for a $500 order and still get the escrow released.
router.post('/payment-intents', auth, renterAuth, async (req, res) => {
  try {
    if (!isPaymentsEnabled()) return res.status(503).json({ success: false, code: 'PAYMENTS_DISABLED', message: 'Payments are currently disabled on the platform.' });
    const { orderId, amount, currency = 'USD', idempotencyKey } = req.body || {};
    if (!orderId || !isUuid(orderId)) return res.status(400).json({ success: false, code: 'invalid_order_id', message: 'orderId is required' });

    const order = await orders.getOrder(orderId, req.user.id); // throws if not the renter's order
    const expectedMinor = Math.round(Number(order.total) * 100);
    if (!Number.isFinite(expectedMinor) || expectedMinor <= 0) {
      return res.status(409).json({ success: false, code: 'order_not_payable', message: 'This order has no payable total' });
    }
    const claimedMinor = amount === undefined || amount === null ? expectedMinor : Math.round(Number(amount) * 100);
    if (!Number.isFinite(claimedMinor) || claimedMinor !== expectedMinor) {
      return res.status(409).json({
        success: false, code: 'amount_mismatch',
        message: 'The amount does not match the order total',
        expected: expectedMinor / 100
      });
    }

    const pi = await money.createPaymentIntentForOrder({
      userId: req.user.id, orderId, amountMinor: expectedMinor, currency, idempotencyKey: idempotencyKey || req.get('Idempotency-Key')
    });
    res.status(201).json({ success: true, paymentIntent: pi });
  } catch (error) { handleError(error, res); }
});

router.get('/payment-intents/:id', auth, async (req, res) => {
  try {
    const pi = await money.getPaymentIntent(req.params.id);
    if (!pi) return res.status(404).json({ success: false, code: 'not_found', message: 'Payment intent not found' });
    if (pi.userId !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, code: 'forbidden', message: 'This payment is not yours' });
    }
    res.json({ success: true, paymentIntent: pi });
  } catch (error) { handleError(error, res); }
});

// ─── Webhook (Stripe) ─────────────────────────────────────────────────────────
const creditWalletTopup = async (event, object, { paid, amountMinor, paymentIntentId = null, checkoutSessionId = null }) => {
  const metadata = object && object.metadata;
  if (!metadata || metadata.kind !== 'wallet_topup') return false;
  if (!paid) return true; // delayed methods emit a later success event

  const userId = String(metadata.userId || '');
  const requestId = String(metadata.depositRequestId || '');
  const currency = String(object.currency || 'usd').toLowerCase();
  if (!isUuid(userId) || !/^[A-Za-z0-9_-]{16,80}$/.test(requestId) ||
      !Number.isInteger(amountMinor) || amountMinor < 500 || amountMinor > 50000 || currency !== 'usd') {
    console.error('[stripe] refused malformed wallet top-up event', event.id);
    return true;
  }

  const result = await money.creditWalletDeposit({
    userId,
    amount: amountMinor / 100,
    source: requestId,
    eventId: event.id,
    paymentIntentId,
    checkoutSessionId,
    requestId
  });

  // The wallet ledger is authoritative. Keep the legacy external intent row as
  // a best-effort mirror; a failure here must not undo or re-credit the wallet.
  if (paymentIntentId) {
    try {
      await money.recordPaymentIntent({
        id: paymentIntentId,
        userId,
        amountMinor,
        currency: 'USD',
        status: 'succeeded',
        metadata: { kind: 'wallet_topup', depositRequestId: requestId }
      });
    } catch (error) {
      console.error('[stripe] wallet credited but intent mirror failed:', error.message);
    }
  }
  console.log('[stripe] wallet top-up:', result && result.status, requestId);
  return true;
};

router.post('/webhooks/stripe', async (req, res) => {
  const sig = req.get('stripe-signature');
  let event;
  try {
    event = stripe.verifyWebhook(req.rawBody, sig);
  } catch (error) {
    return res.status(400).json({ success: false, code: 'invalid_signature', message: error.message });
  }
  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object;
        const paymentIntentId = typeof session.payment_intent === 'string'
          ? session.payment_intent
          : session.payment_intent?.id || null;
        await creditWalletTopup(event, session, {
          paid: session.payment_status === 'paid',
          amountMinor: session.amount_total,
          paymentIntentId,
          checkoutSessionId: session.id
        });
        break;
      }
      case 'payment_intent.succeeded': {
        const pi = event.data.object;
        if (await creditWalletTopup(event, pi, {
          paid: pi.status === 'succeeded',
          amountMinor: pi.amount,
          paymentIntentId: pi.id
        })) break;
        await money.updatePaymentIntentStatus(pi.id, 'succeeded');
        // Hold funds in escrow for the rental if present
        if (pi.metadata && pi.metadata.rentalId) {
          await money.createEscrowHold({
            rentalId: pi.metadata.rentalId,
            paymentIntentId: pi.id,
            amountMinor: pi.amount,
            currency: (pi.currency || 'usd').toUpperCase()
          });
        }
        break;
      }
      case 'payment_intent.payment_failed': {
        const pi = event.data.object;
        await money.updatePaymentIntentStatus(pi.id, 'failed');
        break;
      }
      case 'account.updated': {
        // providers refresh on next /stripe-account/refresh call.
        break;
      }
      default:
        break;
    }
    res.json({ received: true });
  } catch (error) {
    console.error('Webhook handling error:', error);
    res.status(500).json({ success: false, code: 'webhook_error', message: error.message });
  }
});

// ─── Escrow ───────────────────────────────────────────────────────────────────
router.get('/escrow/:rentalId', auth, async (req, res) => {
  try {
    if (!isUuid(req.params.rentalId)) return res.status(400).json({ success: false, code: 'invalid_id', message: 'Invalid rental id' });
    const rental = await loadRentalForCaller(req, res);
    if (!rental) return;
    const hold = await money.getEscrowHold(req.params.rentalId);
    res.json({ success: true, hold });
  } catch (error) { handleError(error, res); }
});

// Releasing or refunding escrow is part of settlement (settleRental): it pays
// the provider the actual cost, refunds the unused time and applies the
// compensation rules. A manual trigger would skip all of that — and a renter
// could refund someone else's hold.
router.post('/escrow/:rentalId/release', auth, providerAuth, async (req, res) => {
  automatic(res, 'Releasing escrow');
});

router.post('/escrow/:rentalId/refund', auth, renterAuth, async (req, res) => {
  automatic(res, 'Refunding escrow');
});

// ─── Payouts ──────────────────────────────────────────────────────────────────
router.get('/payouts', auth, providerAuth, async (req, res) => {
  try {
    const payouts = await money.listPayouts(req.user.id);
    res.json({ success: true, payouts });
  } catch (error) { handleError(error, res); }
});

// Payouts are batched weekly by the enforcer (minimum, Monday, T+7 hold,
// dispute freeze, cap). Letting a provider schedule its own amount and delay
// would bypass every one of those guarantees.
router.post('/payouts/schedule', auth, providerAuth, async (req, res) => {
  automatic(res, 'Scheduling a payout');
});

// ─── Refunds (renter) ─────────────────────────────────────────────────────────
// Only the owner of the payment may request a refund, and never more than that
// payment's remaining amount. With payments off, intake is a clean 503.
router.post('/refunds', auth, renterAuth, async (req, res) => {
  try {
    if (!isPaymentsEnabled()) return res.status(503).json({ success: false, code: 'PAYMENTS_DISABLED', message: 'Payments are currently disabled on the platform.' });
    const { paymentIntentId, rentalId, amount, currency = 'USD', reason, idempotencyKey } = req.body || {};
    if (!paymentIntentId) return res.status(400).json({ success: false, code: 'invalid_input', message: 'paymentIntentId is required' });
    const pi = await money.getPaymentIntent(paymentIntentId);
    if (!pi) return res.status(404).json({ success: false, code: 'not_found', message: 'Payment intent not found' });
    if (pi.userId !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, code: 'forbidden', message: 'This payment is not yours' });
    }
    const paidMinor = Math.round(Number(pi.amountMinor) || 0);
    const amountMinor = Math.round(Number(amount) * 100);
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) return res.status(400).json({ success: false, code: 'invalid_amount', message: 'amount must be positive' });
    if (paidMinor > 0 && amountMinor > paidMinor) {
      return res.status(400).json({ success: false, code: 'refund_exceeds_payment', message: `Refund cannot exceed the payment ($${(paidMinor / 100).toFixed(2)})` });
    }
    const record = await money.createRefundRecord({ paymentIntentId, rentalId, amountMinor, currency, reason, idempotencyKey: idempotencyKey || req.get('Idempotency-Key') });
    // If Stripe configured, issue the refund upstream too.
    if (stripe.isStripeConfigured()) {
      try {
        const sr = await stripe.createRefund({ paymentIntentId, amountMinor, reason: reason === 'duplicate' ? 'duplicate' : 'requested_by_customer', idempotencyKey: idempotencyKey || req.get('Idempotency-Key') });
        await money.updateRefundStatus(record.id, 'succeeded', sr.id);
      } catch {
        await money.updateRefundStatus(record.id, 'failed');
      }
    }
    res.status(201).json({ success: true, refund: record });
  } catch (error) { handleError(error, res); }
});

// ─── Invoices ─────────────────────────────────────────────────────────────────
router.get('/invoices', auth, async (req, res) => {
  try {
    const invoices = await money.listInvoices(req.user.id);
    res.json({ success: true, invoices });
  } catch (error) { handleError(error, res); }
});

router.post('/invoices', auth, async (req, res) => {
  try {
    const { rentalId, orderId, amount, currency = 'USD', pdfUrl } = req.body || {};
    const amountMinor = Math.round(Number(amount) * 100);
    if (!Number.isFinite(amountMinor) || amountMinor < 0) return res.status(400).json({ success: false, code: 'invalid_amount', message: 'amount must be >= 0' });
    const invoice = await money.createInvoice({ userId: req.user.id, rentalId, orderId, amountMinor, currency, pdfUrl });
    res.status(201).json({ success: true, invoice });
  } catch (error) { handleError(error, res); }
});

// eslint-disable-next-line no-unused-vars
router.use((error, req, res, next) => {
  if (error instanceof money.MoneyUnavailable || error instanceof money.MoneyError) {
    return res.status(error.status || 400).json({ success: false, code: error.code, message: error.message, ...(error.extra || {}) });
  }
  if (error && error.code === 'stripe_unavailable') {
    return res.status(503).json({ success: false, code: 'stripe_unavailable', message: error.message });
  }
  console.error('Money route error:', error);
  return res.status(500).json({ success: false, code: 'server_error', message: 'Server error' });
});

module.exports = router;
