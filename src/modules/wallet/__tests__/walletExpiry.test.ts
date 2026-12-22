import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { expiredCashbackPaise, promotionalExpiryDebitAmount } from '../walletExpiry';

const now = new Date();
const later = new Date(now.getTime() + 60_000);
const credit = (amount: number, expiresAt: Date | null = now) => ({
  amount, expiresAt, type: 'CREDIT' as const, pointSource: 'PROMOTIONAL' as const, pointSourceBreakdown: null,
});
const debit = (amount: number, promotional = amount) => ({
  amount, type: 'DEBIT' as const, pointSource: null, expiresAt: null,
  pointSourceBreakdown: { promotional, purchased: amount - promotional },
});

describe('promotionalExpiryDebitAmount', () => {
  it('expires an unused lot at the expiry boundary', () => {
    assert.equal(promotionalExpiryDebitAmount([credit(100)], now), 100);
  });

  it('expires only what is left after spending', () => {
    assert.equal(promotionalExpiryDebitAmount([credit(100), debit(60)], now), 40);
  });

  it('never re-expires a lot on a later run', () => {
    assert.equal(promotionalExpiryDebitAmount([credit(100), debit(100), credit(50, later)], now), 0);
  });

  it('expires nothing when nothing expired or no promo is left', () => {
    assert.equal(promotionalExpiryDebitAmount([credit(100, null)], now), 0);
    assert.equal(promotionalExpiryDebitAmount([credit(50), debit(50)], now), 0);
  });

  it('does not apply earlier spending to a later grant', () => {
    const rows = [credit(200, null), debit(200), credit(92.50)];
    assert.equal(promotionalExpiryDebitAmount(rows, now), 92.50);
    assert.equal(promotionalExpiryDebitAmount([...rows, debit(92.50)], now), 0);
  });

  it('uses the earliest expiry first and respects purchased funding', () => {
    const rows = [credit(40, later), credit(19.01), debit(12, 10)];
    assert.equal(promotionalExpiryDebitAmount(rows, now), 9.01);
    assert.equal(promotionalExpiryDebitAmount(rows, later), 49.01);
  });
});

it('counts only actual expiry withdrawals for the returned order, not spending or other lots', () => {
  const grant = { ...credit(92.50), referenceType: 'CASHBACK', referenceId: 'order' };
  const expiry = { ...debit(92.50), referenceType: 'EXPIRY' };
  assert.equal(expiredCashbackPaise([grant, expiry], 'order'), 9250);
  assert.equal(expiredCashbackPaise([grant, debit(92.50)], 'order'), 0);
  const rows = [credit(20), grant, credit(50, later), debit(30), expiry];
  assert.equal(expiredCashbackPaise(rows, 'order'), 8250);
  assert.equal(expiredCashbackPaise(rows, 'another'), 0);
});
