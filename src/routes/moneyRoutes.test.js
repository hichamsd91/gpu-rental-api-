const express = require('express');
const request = require('supertest');

let mockUser;
let mockPaymentsEnabled;
let mockStripeConfigured;

jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = mockUser; next(); },
  renterAuth: (req, res, next) => req.user?.role === 'renter' ? next() : res.status(403).json({ message: 'renter only' }),
  providerAuth: (_req, _res, next) => next(),
}));

jest.mock('../config/env', () => ({
  isPaymentsEnabled: () => mockPaymentsEnabled,
  isProduction: () => false,
}));

jest.mock('../services/stripeService', () => ({
  isStripeConfigured: () => mockStripeConfigured,
  verifyWebhook: jest.fn(),
}));

jest.mock('../services/moneyService', () => {
  class MoneyError extends Error {
    constructor(message, code = 'money_error', status = 400, extra = {}) {
      super(message); this.code = code; this.status = status; this.extra = extra;
    }
  }
  class MoneyUnavailable extends MoneyError {
    constructor() { super('Money schema missing', 'money_unavailable', 503); }
  }
  return {
    MoneyError,
    MoneyUnavailable,
    createWalletCheckout: jest.fn(),
    creditWalletDeposit: jest.fn(),
    recordPaymentIntent: jest.fn(),
    updatePaymentIntentStatus: jest.fn(),
    createEscrowHold: jest.fn(),
    getStripeAccount: jest.fn(),
    ensureConnectAccount: jest.fn(),
    refreshConnectAccount: jest.fn(),
    getPaymentIntent: jest.fn(),
    createRefundRecord: jest.fn(),
    updateRefundStatus: jest.fn(),
    listPayouts: jest.fn(),
    listInvoices: jest.fn(),
    createInvoice: jest.fn(),
  };
});

jest.mock('../services/orderService', () => ({ getOrder: jest.fn() }));
jest.mock('../services/supabaseService', () => ({ RentalService: { findById: jest.fn() } }));

const stripe = require('../services/stripeService');
const money = require('../services/moneyService');
const router = require('./moneyRoutes');

const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use('/api/money', router);

const USER_ID = '11111111-1111-4111-8111-111111111111';
const RENTAL_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = 'deposit_20261129_1234567890abcdef';

beforeEach(() => {
  jest.clearAllMocks();
  process.env.NODE_ENV = 'test';
  mockPaymentsEnabled = true;
  mockStripeConfigured = true;
  mockUser = { id: USER_ID, role: 'renter', email: 'renter@example.com' };
  money.createWalletCheckout.mockResolvedValue({
    sessionId: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123',
    requestId: REQUEST_ID, amountMinor: 1000, currency: 'USD', paymentStatus: 'unpaid'
  });
  money.creditWalletDeposit.mockResolvedValue({ status: 'credited', transaction_id: 'tx-1', balance: 10 });
  money.recordPaymentIntent.mockResolvedValue({ id: 'pi_123' });
});

describe('POST /api/money/deposits', () => {
  test('is a clean 503 while the master switch is off', async () => {
    mockPaymentsEnabled = false;
    const res = await request(app).post('/api/money/deposits').send({ amount: 10 });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('PAYMENTS_DISABLED');
    expect(money.createWalletCheckout).not.toHaveBeenCalled();
  });

  test('is a clean 503 without Stripe credentials', async () => {
    mockStripeConfigured = false;
    const res = await request(app).post('/api/money/deposits').send({ amount: 10 });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('stripe_unavailable');
  });

  test.each([4.99, 500.01, 5.001, 0, -10, 'nope'])('rejects an unsafe amount: %s', async (amount) => {
    const res = await request(app).post('/api/money/deposits').send({ amount });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_amount');
    expect(money.createWalletCheckout).not.toHaveBeenCalled();
  });

  test('creates a server-priced hosted checkout and returns only safe fields', async () => {
    const res = await request(app).post('/api/money/deposits').send({ amount: 10, requestId: REQUEST_ID });
    expect(res.status).toBe(201);
    expect(money.createWalletCheckout).toHaveBeenCalledWith(expect.objectContaining({
      userId: USER_ID, email: 'renter@example.com', amountMinor: 1000, requestId: REQUEST_ID
    }));
    expect(res.body.checkout.url).toContain('checkout.stripe.com');
    expect(res.body.checkout).not.toHaveProperty('client_secret');
  });

  test('rejects a malformed deposit request id', async () => {
    const res = await request(app).post('/api/money/deposits').send({ amount: 10, requestId: '../evil' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_deposit_request');
  });
});

describe('POST /api/money/webhooks/stripe', () => {
  const metadata = { userId: USER_ID, kind: 'wallet_topup', depositRequestId: REQUEST_ID };
  const event = (type, object) => ({ id: 'evt_test_1', type, data: { object } });

  test('a paid Checkout Session credits the wallet through the idempotent request id', async () => {
    stripe.verifyWebhook.mockReturnValue(event('checkout.session.completed', {
      id: 'cs_test_123', object: 'checkout.session', payment_status: 'paid', amount_total: 1000,
      currency: 'usd', payment_intent: 'pi_123', metadata
    }));

    const res = await request(app).post('/api/money/webhooks/stripe').set('stripe-signature', 'test').send({});
    expect(res.status).toBe(200);
    expect(stripe.verifyWebhook).toHaveBeenCalledWith(expect.any(Buffer), 'test');
    expect(money.creditWalletDeposit).toHaveBeenCalledWith({
      userId: USER_ID, amount: 10, source: REQUEST_ID, eventId: 'evt_test_1',
      paymentIntentId: 'pi_123', checkoutSessionId: 'cs_test_123', requestId: REQUEST_ID
    });
    expect(money.recordPaymentIntent).toHaveBeenCalledWith(expect.objectContaining({ id: 'pi_123', amountMinor: 1000 }));
    expect(money.createEscrowHold).not.toHaveBeenCalled();
  });

  test('the PaymentIntent event uses the same source, so database deduplication covers both deliveries', async () => {
    stripe.verifyWebhook.mockReturnValue(event('payment_intent.succeeded', {
      id: 'pi_123', object: 'payment_intent', status: 'succeeded', amount: 1000, currency: 'usd', metadata
    }));

    const res = await request(app).post('/api/money/webhooks/stripe').set('stripe-signature', 'test').send({});
    expect(res.status).toBe(200);
    expect(money.creditWalletDeposit).toHaveBeenCalledWith(expect.objectContaining({
      source: REQUEST_ID, amount: 10, paymentIntentId: 'pi_123', checkoutSessionId: null
    }));
  });

  test('an unpaid session never credits the wallet', async () => {
    stripe.verifyWebhook.mockReturnValue(event('checkout.session.completed', {
      id: 'cs_test_123', payment_status: 'unpaid', amount_total: 1000, currency: 'usd', metadata
    }));
    const res = await request(app).post('/api/money/webhooks/stripe').set('stripe-signature', 'test').send({});
    expect(res.status).toBe(200);
    expect(money.creditWalletDeposit).not.toHaveBeenCalled();
  });

  test('a malformed signed top-up is acknowledged but never credited', async () => {
    stripe.verifyWebhook.mockReturnValue(event('payment_intent.succeeded', {
      id: 'pi_123', status: 'succeeded', amount: 100, currency: 'usd',
      metadata: { kind: 'wallet_topup', userId: USER_ID }
    }));
    const res = await request(app).post('/api/money/webhooks/stripe').set('stripe-signature', 'test').send({});
    expect(res.status).toBe(200);
    expect(money.creditWalletDeposit).not.toHaveBeenCalled();
  });

  test('an invalid signature is rejected before any money call', async () => {
    stripe.verifyWebhook.mockImplementation(() => { throw new Error('bad signature'); });
    const res = await request(app).post('/api/money/webhooks/stripe').set('stripe-signature', 'bad').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_signature');
    expect(money.creditWalletDeposit).not.toHaveBeenCalled();
  });

  test('the legacy rental payment intent still updates status and escrow', async () => {
    stripe.verifyWebhook.mockReturnValue(event('payment_intent.succeeded', {
      id: 'pi_order', status: 'succeeded', amount: 2500, currency: 'usd',
      metadata: { userId: USER_ID, rentalId: RENTAL_ID }
    }));
    const res = await request(app).post('/api/money/webhooks/stripe').set('stripe-signature', 'test').send({});
    expect(res.status).toBe(200);
    expect(money.creditWalletDeposit).not.toHaveBeenCalled();
    expect(money.updatePaymentIntentStatus).toHaveBeenCalledWith('pi_order', 'succeeded');
    expect(money.createEscrowHold).toHaveBeenCalledWith(expect.objectContaining({ rentalId: RENTAL_ID, amountMinor: 2500 }));
  });
});
