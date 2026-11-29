const express = require('express');
const request = require('supertest');

jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = { id: '11111111-1111-4111-8111-111111111111', role: 'renter' }; next(); },
}));

jest.mock('../services/supabaseService', () => ({
  TransactionService: { create: jest.fn(), findByUserId: jest.fn() },
  WalletService: { getOrCreate: jest.fn() },
}));

const { TransactionService } = require('../services/supabaseService');
const router = require('./paymentRoutes');
const app = express();
app.use(express.json());
app.use('/api/payments', router);

beforeEach(() => jest.clearAllMocks());

test('the legacy deposit path is retired and cannot write a fake pending row', async () => {
  const res = await request(app).post('/api/payments/deposit').send({ amount: 10, paymentMethodId: 'pm_fake' });
  expect(res.status).toBe(410);
  expect(res.body.code).toBe('use_checkout');
  expect(TransactionService.create).not.toHaveBeenCalled();
});

test('the legacy rental charge path is handled by the rental lifecycle', async () => {
  const res = await request(app).post('/api/payments/process').send({ rentalId: '22222222-2222-4222-8222-222222222222', amount: 10 });
  expect(res.status).toBe(410);
  expect(res.body.code).toBe('handled_automatically');
  expect(TransactionService.create).not.toHaveBeenCalled();
});
