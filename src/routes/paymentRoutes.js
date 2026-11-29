const express = require('express');
const router = express.Router();
const { TransactionService, WalletService } = require('../services/supabaseService');
const { auth } = require('../middleware/auth');
const { parsePagedQuery } = require('../middleware/validation');

// @desc    Get wallet balance
// @route   GET /api/payments/wallet
// @access  Private
router.get('/wallet', auth, async (req, res) => {
  try {
    const wallet = await WalletService.getOrCreate(req.user.id);
    res.json({ success: true, wallet });
  } catch (error) {
    console.error('Get wallet error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @desc    Retired direct deposit path
// @route   POST /api/payments/deposit
// @access  Private
// Wallet funding is hosted Stripe Checkout at POST /api/money/deposits. This
// legacy path only wrote a pending row and could never credit a wallet.
router.post('/deposit', auth, (_req, res) => {
  res.status(410).json({
    success: false,
    code: 'use_checkout',
    message: 'Use POST /api/money/deposits to open a secure Stripe Checkout Session.'
  });
});

// @desc    Get transactions
// @route   GET /api/payments/transactions
// @access  Private
router.get('/transactions', auth, async (req, res) => {
  try {
    const { type } = req.query;
    const { page, limit } = parsePagedQuery(req.query);

    const result = await TransactionService.findByUserId(req.user.id, { type }, { page, limit });
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Get transactions error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @desc    Retired client-triggered rental charge
// @route   POST /api/payments/process
// @access  Private
// Starting a rental debits the wallet atomically; settlement records the real
// charge/refund. A client-created pending charge would bypass both rules.
router.post('/process', auth, (_req, res) => {
  res.status(410).json({
    success: false,
    code: 'handled_automatically',
    message: 'Rental charges are handled automatically by the rental lifecycle.'
  });
});

module.exports = router;
