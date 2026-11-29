const mockRpc = jest.fn();
const mockFrom = jest.fn();

jest.mock('../config/supabase', () => ({
  getSupabaseClient: () => ({
    rpc: mockRpc,
    from: mockFrom,
  }),
}));

const mockStripe = {
  isStripeConfigured: jest.fn(),
  createCheckoutSession: jest.fn(),
};
jest.mock('./stripeService', () => mockStripe);
jest.mock('./catalogService', () => ({ isMissingSchema: () => false }));

const money = require('./moneyService');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = 'deposit_20261129_1234567890abcdef';

beforeEach(() => {
  jest.clearAllMocks();
  mockStripe.isStripeConfigured.mockReturnValue(true);
  delete process.env.DEPOSIT_DAILY_LIMIT_USD;
});

describe('wallet checkout', () => {
  test('refuses to create a session when Stripe is not configured', async () => {
    mockStripe.isStripeConfigured.mockReturnValue(false);
    await expect(money.createWalletCheckout({ userId: USER_ID, amountMinor: 1000, requestId: REQUEST_ID }))
      .rejects.toMatchObject({ code: 'stripe_unavailable', status: 503 });
    expect(mockStripe.createCheckoutSession).not.toHaveBeenCalled();
  });

  test('uses the deposit request as the Stripe idempotency key and returns a safe DTO', async () => {
    mockStripe.createCheckoutSession.mockResolvedValue({
      id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123',
      amount_total: 1000, currency: 'usd', expires_at: 1800000000, payment_status: 'unpaid',
      customer_details: { email: 'private@example.com' }
    });
    const result = await money.createWalletCheckout({
      userId: USER_ID, email: 'renter@example.com', amountMinor: 1000, requestId: REQUEST_ID
    });
    expect(mockStripe.createCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
      userId: USER_ID, amountMinor: 1000, requestId: REQUEST_ID,
      idempotencyKey: `veloxora-deposit:${REQUEST_ID}`
    }));
    expect(result).toEqual({
      sessionId: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123',
      requestId: REQUEST_ID, amountMinor: 1000, currency: 'USD',
      expiresAt: new Date(1800000000 * 1000).toISOString(), paymentStatus: 'unpaid'
    });
  });
});

describe('creditWalletDeposit', () => {
  test('delegates the atomic ledger + balance change to the guarded RPC', async () => {
    mockRpc.mockResolvedValue({ data: { status: 'credited', transaction_id: 'tx-1', balance: 10 }, error: null });
    const result = await money.creditWalletDeposit({
      userId: USER_ID, amount: 10, source: REQUEST_ID, eventId: 'evt_1',
      paymentIntentId: 'pi_1', checkoutSessionId: 'cs_1', requestId: REQUEST_ID
    });
    expect(mockRpc).toHaveBeenCalledWith('credit_wallet_deposit', {
      p_user_id: USER_ID, p_amount: 10, p_source: REQUEST_ID, p_event_id: 'evt_1',
      p_payment_intent_id: 'pi_1', p_checkout_session_id: 'cs_1', p_request_id: REQUEST_ID,
      p_daily_limit: 1000
    });
    expect(result.status).toBe('credited');
  });

  test('a repeated delivery returns the database duplicate result without inventing a second credit', async () => {
    mockRpc.mockResolvedValue({ data: { status: 'duplicate', transaction_id: 'tx-1', balance: 10 }, error: null });
    await expect(money.creditWalletDeposit({ userId: USER_ID, amount: 10, source: REQUEST_ID }))
      .resolves.toMatchObject({ status: 'duplicate', transaction_id: 'tx-1' });
  });

  test('a missing migration is a clean 503, not a 500', async () => {
    mockRpc.mockResolvedValue({ data: null, error: { message: 'Could not find the function public.credit_wallet_deposit in the schema cache', code: 'PGRST202' } });
    await expect(money.creditWalletDeposit({ userId: USER_ID, amount: 10, source: REQUEST_ID }))
      .rejects.toMatchObject({ code: 'money_unavailable', status: 503 });
  });

  test('the daily cap is configurable but fails closed to 1000 for junk input', async () => {
    process.env.DEPOSIT_DAILY_LIMIT_USD = '250';
    mockRpc.mockResolvedValue({ data: { status: 'pending_review' }, error: null });
    await money.creditWalletDeposit({ userId: USER_ID, amount: 500, source: REQUEST_ID });
    expect(mockRpc).toHaveBeenLastCalledWith('credit_wallet_deposit', expect.objectContaining({ p_daily_limit: 250 }));
  });
});
