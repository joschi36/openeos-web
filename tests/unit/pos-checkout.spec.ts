import { expect, test } from '@playwright/test';

import {
  checkoutDue,
  displayPayable,
  isManualDiscountValid,
  roundedPayable,
  discountSplit,
  parseCustomTip,
} from '@/app/[locale]/device/pos/utils/checkout-money';
import { mergeOpenTables } from '@/app/[locale]/device/pos/utils/tables';
import type { ParkedCart } from '@/stores/cart-store';
import { EUR_FALLBACK } from '@/lib/money/currencies';
import type { CurrencyDefinition } from '@/lib/money/types';

/*
 * Kasse: Zahlbetrag, den die API bucht (CHF 5-Rappen). Reine
 * Hilfsfunktionen; die React-Teile (Pay-Sheet) rufen sie nur auf.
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

test.describe('checkoutDue', () => {
  test('CHF rounds goods + pfand - discount to 0.05', () => {
    expect(checkoutDue({ goods: 12.33 }, CHF)).toEqual({ due: 12.35, rounding: 0.02 });
    expect(checkoutDue({ goods: 12.32 }, CHF)).toEqual({ due: 12.3, rounding: -0.02 });
    expect(checkoutDue({ goods: 10, pfand: 2.33 }, CHF)).toEqual({ due: 12.35, rounding: 0.02 });
    expect(checkoutDue({ goods: 14.33, discount: 2 }, CHF)).toEqual({ due: 12.35, rounding: 0.02 });
  });

  test('EUR is a no-op', () => {
    expect(checkoutDue({ goods: 12.33 }, EUR_FALLBACK)).toEqual({ due: 12.33, rounding: 0 });
    expect(checkoutDue({ goods: 12.33, pfand: 1, discount: 0.5 }, EUR_FALLBACK)).toEqual({ due: 12.83, rounding: 0 });
  });

  test('the tip is outside the rounding base', () => {
    expect(checkoutDue({ goods: 12.33, tip: 1 }, CHF)).toEqual({ due: 13.35, rounding: 0.02 });
  });

  test('never below zero', () => {
    expect(checkoutDue({ goods: 1, discount: 5 }, CHF)).toEqual({ due: 0, rounding: 0 });
  });
});

test.describe('payable due with open orders', () => {
  test('a discount covers the new items first, the rest goes to the open orders', () => {
    expect(discountSplit(3, 10, true)).toEqual({ forNew: 3, forOpen: 0 });
    expect(discountSplit(12, 10, true)).toEqual({ forNew: 10, forOpen: 2 });
    expect(discountSplit(4, 0, false)).toEqual({ forNew: 0, forOpen: 4 });
  });
});

test.describe('custom tip', () => {
  test('CHF: only multiples of 0.05', () => {
    expect(parseCustomTip('1,25', CHF)).toEqual({ tip: 1.25, valid: true });
    expect(parseCustomTip('1.23', CHF)).toEqual({ tip: 0, valid: false });
    expect(parseCustomTip('', CHF)).toEqual({ tip: 0, valid: true });
    expect(parseCustomTip('abc', CHF)).toEqual({ tip: 0, valid: true });
    expect(parseCustomTip('-2', CHF)).toEqual({ tip: 0, valid: true });
  });

  test('EUR: cents as before', () => {
    expect(parseCustomTip('1,23', EUR_FALLBACK)).toEqual({ tip: 1.23, valid: true });
    expect(parseCustomTip('1.234', EUR_FALLBACK)).toEqual({ tip: 1.23, valid: true });
  });
});

test.describe('fix round 1', () => {
  test('displayed payable is step-rounded: CHF 12.33 -> 12.35, EUR unchanged', () => {
    expect(roundedPayable(12.33, CHF)).toBe(12.35);
    expect(roundedPayable(12.32, CHF)).toBe(12.3);
    expect(roundedPayable(12.33, EUR_FALLBACK)).toBe(12.33);
    // offene Bestellungen liegen schon auf dem Schritt: nur der Warenkorb wird gerundet
    expect(displayPayable(12.33, 7.35, CHF)).toBe(19.7);
    expect(displayPayable(0, 7.35, CHF)).toBe(7.35);
  });

  test('parked-cart amount in the open-tables list is step-rounded', () => {
    const parked = {
      'ev:togo': {
        context: { kind: 'togo' },
        updatedAt: 1,
        appliedVouchers: [],
        pfandReturns: [],
        items: [{ id: 'i', quantity: 1, unitPrice: 12.33, pfandType: null, refillCount: 0 }],
      },
    } as unknown as Record<string, ParkedCart>;
    expect(mergeOpenTables([], parked, 'ev', false, CHF)[0].amount).toBe(12.35);
    expect(mergeOpenTables([], parked, 'ev', false, EUR_FALLBACK)[0].amount).toBe(12.33);
  });

  test('manual discount must be on the step', () => {
    expect(isManualDiscountValid(2.5, CHF)).toBe(true);
    expect(isManualDiscountValid(2.33, CHF)).toBe(false);
    expect(isManualDiscountValid(2.33, EUR_FALLBACK)).toBe(true);
  });
});
