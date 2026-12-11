import { currencyFromOrg, EUR_FALLBACK } from '@/lib/money/currencies';
import { formatMoney } from '@/lib/money/format-money';
import type { CurrencyDefinition } from '@/lib/money/types';
import { expect, test } from '@playwright/test';

/*
 * Geld-Kern: Formatierung und Waehrung der Organisation.
 */

const CHF: CurrencyDefinition = {
  code: 'CHF',
  minorUnits: 2,
  symbol: 'CHF',
  short: 'Fr.',
  ascii: 'CHF',
  roundingStep: 0.05,
  format: { decimalSeparator: '.', groupSeparator: "'", symbolFirst: true },
};

test.describe('formatMoney', () => {
  test('EUR mit Punkt-Gruppierung und nachgestelltem Symbol', () => {
    expect(formatMoney(1234.5, EUR_FALLBACK)).toBe('1.234,50 €');
  });
  test('CHF mit Apostroph und vorangestelltem Symbol', () => {
    expect(formatMoney(1234.5, CHF)).toBe("CHF 1'234.50");
  });
  test('negativer CHF-Betrag', () => {
    expect(formatMoney(-3.6, CHF)).toBe('CHF -3.60');
  });
  test('Kurzform', () => {
    expect(formatMoney(12.5, CHF, 'short')).toBe('Fr. 12.50');
  });
  test('String-Betrag und ascii', () => {
    expect(formatMoney('12.5', EUR_FALLBACK, 'ascii')).toBe('12,50 EUR');
  });
  test('kein -0,00', () => {
    expect(formatMoney(-0.001, EUR_FALLBACK)).toBe('0,00 €');
  });
});

test.describe('currencyFromOrg', () => {
  test('Fallback auf EUR ohne Waehrung', () => {
    expect(currencyFromOrg(null)).toBe(EUR_FALLBACK);
    expect(currencyFromOrg(undefined)).toBe(EUR_FALLBACK);
    expect(currencyFromOrg({})).toBe(EUR_FALLBACK);
    expect(currencyFromOrg({ currency: null })).toBe(EUR_FALLBACK);
  });
  test('nutzt Waehrung der Organisation', () => {
    expect(currencyFromOrg({ currency: CHF })).toBe(CHF);
  });
});
