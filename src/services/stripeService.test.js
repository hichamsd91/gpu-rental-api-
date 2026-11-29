const mockCheckoutCreate = jest.fn();
const mockConstructEvent = jest.fn();

jest.mock('stripe', () => jest.fn().mockImplementation(() => ({
  checkout: { sessions: { create: mockCheckoutCreate } },
  webhooks: { constructEvent: mockConstructEvent },
})));

process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_mock';
const stripe = require('./stripeService');

beforeEach(() => {
  jest.clearAllMocks();
  mockCheckoutCreate.mockResolvedValue({ id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123' });
});

describe('createCheckoutSession', () => {
  const base = {
    amountMinor: 1000,
    userId: '11111111-1111-4111-8111-111111111111',
    requestId: 'deposit_20261129_1234567890abcdef',
    successUrl: 'https://veloxora-app.web.app/#/wallet/deposit?checkout=success',
    cancelUrl: 'https://veloxora-app.web.app/#/wallet/deposit?checkout=cancelled'
  };

  test('builds a USD hosted session with server-side amount and top-up metadata', async () => {
    await stripe.createCheckoutSession({ ...base, email: 'renter@example.com', idempotencyKey: 'deposit-key' });
    expect(mockCheckoutCreate).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'payment',
      line_items: [expect.objectContaining({
        quantity: 1,
        price_data: expect.objectContaining({ currency: 'usd', unit_amount: 1000 })
      })],
      metadata: expect.objectContaining({ kind: 'wallet_topup', depositRequestId: base.requestId }),
      payment_intent_data: { metadata: expect.objectContaining({ kind: 'wallet_topup', depositRequestId: base.requestId }) },
      customer_email: 'renter@example.com',
      success_url: base.successUrl,
      cancel_url: base.cancelUrl
    }), { idempotencyKey: 'deposit-key' });
  });

  test.each([499, 50001, 1000.5])('refuses an amount outside the closed $5-$500 range: %s', async (amountMinor) => {
    await expect(stripe.createCheckoutSession({ ...base, amountMinor }))
      .rejects.toMatchObject({ code: 'invalid_checkout_amount' });
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  test('refuses a request id that could escape metadata or the idempotency namespace', async () => {
    await expect(stripe.createCheckoutSession({ ...base, requestId: '../bad' }))
      .rejects.toMatchObject({ code: 'invalid_deposit_request' });
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });
});

describe('verifyWebhook', () => {
  test('uses the raw body and a five-minute replay tolerance', () => {
    const raw = Buffer.from('{"id":"evt_1"}');
    mockConstructEvent.mockReturnValue({ id: 'evt_1' });
    expect(stripe.verifyWebhook(raw, 'sig')).toEqual({ id: 'evt_1' });
    expect(mockConstructEvent).toHaveBeenCalledWith(raw, 'sig', 'whsec_mock', 300);
  });
});
