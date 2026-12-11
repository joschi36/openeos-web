import { expect, test } from '@playwright/test';

import de from '../../src/messages/de.json';
import en from '../../src/messages/en.json';
import { batchPaymentFields, newChargeRequestId } from '@/app/[locale]/device/pos/utils/pay-result';
import {
  cartDiscount,
  cartDue,
  chargeTargetIds,
  checkoutDue,
  createAndPayFields,
  displayPayable,
  isManualDiscountValid,
  roundedPayable,
  stampCharge,
  discountSplit,
  discountLimit,
  discountReachesOpenOrders,
  dueFromMismatch,
  expectedTotalOf,
  parseCustomTip,
  payableDue,
  payErrorAction,
  settledFromBatch,
  settledFromOrder,
  tabDue,
  withChargeRequestId,
} from '@/app/[locale]/device/pos/utils/checkout-money';
import { mergeOpenTables } from '@/app/[locale]/device/pos/utils/tables';
import { cartPayable, type CartContents, type ParkedCart } from '@/stores/cart-store';
import { EUR_FALLBACK } from '@/lib/money/currencies';
import type { CurrencyDefinition } from '@/lib/money/types';

/*
 * Kasse: Zahlbetrag, den die API bucht (CHF 5-Rappen), expectedTotal,
 * requestId und Wiederholungen. Reine Hilfsfunktionen; die React-Teile
 * (Quote-Abfrage, Pay-Sheet) rufen sie nur auf.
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

  test('EUR: a discount may reach the open orders, the amount is computed as before', () => {
    expect(discountReachesOpenOrders(EUR_FALLBACK)).toBe(true);
    expect(discountLimit(4.33, 7.35, EUR_FALLBACK)).toBe(11.68);
    // gleiche Rechnung wie vorher: offen + Warenkorb + Pfand − Rabatt, auf Cent
    const before = (sentOpen: number, goods: number, pfand: number, discount: number) =>
      Math.max(0, Math.round((sentOpen + goods + pfand - discount) * 100) / 100);
    for (const [sentOpen, goods, pfand, requested, sentDiscountable] of [
      [7.35, 4.33, 0, 10, 7.35],
      [7.35, 4.33, 2, 2, 7.35],
      [12.1, 0, 0, 3, 12.1],
      [0.3, 0.1, 0.2, 0, 0.3],
      [5, 1.15, 0, 20, 4],
    ]) {
      const discount = Math.min(requested, discountLimit(goods, sentDiscountable, EUR_FALLBACK));
      expect(tabDue({ sentOpen, goods, pfand, discount }, EUR_FALLBACK)).toBe(before(sentOpen, goods, pfand, discount));
    }
  });

  test('CHF: a discount only reaches the new items, capped on the step', () => {
    expect(discountReachesOpenOrders(CHF)).toBe(false);
    expect(discountLimit(4.35, 7.35, CHF)).toBe(4.35);
    // Warenwert neben dem Schritt (alte Preise): abgerundet, damit der Rabatt auf dem Schritt liegt
    expect(discountLimit(4.33, 7.35, CHF)).toBe(4.3);
    expect(discountLimit(0, 7.35, CHF)).toBe(0);
  });

  test('CHF: open orders (on the step) plus the rounded new order', () => {
    // offen 7.35, neu 4.33 mit 2.00 Rabatt: 7.35 + round(2.33) = 7.35 + 2.35
    expect(tabDue({ sentOpen: 7.35, goods: 4.33, pfand: 0, discount: 2 }, CHF)).toBe(9.7);
    // Rabatt größer als der Warenwert: gedeckelt auf 4.30, Rest 0.03 rundet auf 0.05
    const capped = Math.min(10, discountLimit(4.33, 7.35, CHF));
    expect(tabDue({ sentOpen: 7.35, goods: 4.33, pfand: 0, discount: capped }, CHF)).toBe(7.4);
    // nur offene Bestellungen: kein Rabatt, genau der offene Betrag
    const none = Math.min(3, discountLimit(0, 7.35, CHF));
    expect(none).toBe(0);
    expect(tabDue({ sentOpen: 7.35, goods: 0, pfand: 0, discount: none }, CHF)).toBe(7.35);
    // mit Pfand: 7.35 + round(4.30 + 2.02 − 1.00 = 5.32) = 7.35 + 5.30
    expect(tabDue({ sentOpen: 7.35, goods: 4.3, pfand: 2.02, discount: 1 }, CHF)).toBe(12.65);
  });

  test('only open orders: exactly the quote', () => {
    expect(payableDue({ currency: CHF, goods: 0, pfand: 0, discount: 0, hasNewItems: false, quotedOpen: 7.35 })).toBe(7.35);
  });

  test('no open orders: local checkoutDue, quote not needed', () => {
    expect(payableDue({ currency: CHF, goods: 12.33, pfand: 0, discount: 0, hasNewItems: true, quotedOpen: null })).toBe(12.35);
  });

  test('mixed: quote of the open orders + checkoutDue of the new items', () => {
    expect(payableDue({ currency: CHF, goods: 12.33, pfand: 0, discount: 0, hasNewItems: true, quotedOpen: 7.35 })).toBe(19.7);
    // 2.00 Rabatt: komplett auf die neuen Positionen (letzte Bestellung zuerst)
    expect(payableDue({ currency: CHF, goods: 14.33, pfand: 0, discount: 2, hasNewItems: true, quotedOpen: 7.35, hasOpen: true })).toBe(19.7);
  });

  test('open orders but no quote yet: unknown (null)', () => {
    expect(payableDue({ currency: CHF, goods: 0, pfand: 0, discount: 0, hasNewItems: false, quotedOpen: null, hasOpen: true })).toBeNull();
  });
});

test.describe('expectedTotal', () => {
  test('is what the payment method collects: due + tip - tokens, at least 0', () => {
    expect(expectedTotalOf({ due: 12.35, tip: 0, tokenValue: 0 })).toBe(12.35);
    expect(expectedTotalOf({ due: 12.35, tip: 1, tokenValue: 0 })).toBe(13.35);
    expect(expectedTotalOf({ due: 12.35, tip: 0, tokenValue: 5 })).toBe(7.35);
    expect(expectedTotalOf({ due: 12.35, tip: 0, tokenValue: 20 })).toBe(0);
  });

  test('is sent with the requestId on batch payments', () => {
    const serverQuote = { serverQuote: true };
    const fields = batchPaymentFields({ method: 'card', tip: 0, requestId: 'r-1', expectedTotal: 12.35 }, serverQuote);
    expect(fields).toMatchObject({ paymentMethod: 'card', requestId: 'r-1', expectedTotal: 12.35 });
    // ohne beides (Altdaten im sessionStorage) wie bisher
    expect(batchPaymentFields({ method: 'card', tip: 0 }, serverQuote)).toEqual({ paymentMethod: 'card' });
  });

  test('create-and-pay keeps expectedTotal but never sends requestId', () => {
    const payment = createAndPayFields(
      batchPaymentFields({ method: 'card', tip: 0, requestId: 'r-1', expectedTotal: 12.35 }, { serverQuote: true }),
    );
    expect(payment).toMatchObject({ expectedTotal: 12.35 });
    expect('requestId' in payment).toBe(false);
  });
});

test.describe('requestId', () => {
  test('is a UUID, new per call', () => {
    const a = newChargeRequestId();
    const b = newChargeRequestId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a).not.toBe(b);
  });

  test('a retry of the unsaved result keeps requestId and expectedTotal, a new sale gets a new id', () => {
    let n = 0;
    const make = () => `id-${++n}`;
    const first = withChargeRequestId({ method: 'sumup', tip: 0, transactionId: 'TX' }, null, make);
    expect(first.requestId).toBe('id-1');
    // „Erneut speichern“ führt dasselbe PayResult (aus sessionStorage) noch einmal aus
    const stored = JSON.parse(JSON.stringify({ ...first, expectedTotal: 12.35 }));
    const retry = withChargeRequestId(stored, null, make);
    expect(retry.requestId).toBe('id-1');
    expect(retry.expectedTotal).toBe(12.35);
    expect(n).toBe(1);
    // neuer Verkauf = neues PayResult ohne ID
    const next = withChargeRequestId({ method: 'sumup', tip: 0, transactionId: 'TY' }, null, make);
    expect(next.requestId).toBe('id-2');
  });

  test('a failed attempt without a stored result reuses the pending id', () => {
    let n = 0;
    const make = () => `id-${++n}`;
    expect(withChargeRequestId({ method: 'cash', tip: 0 }, 'pending', make).requestId).toBe('pending');
    expect(n).toBe(0);
  });
});

test.describe('replay', () => {
  test('batch: the done figures come from the response, not from local totals', () => {
    const settled = settledFromBatch({
      totalPaid: 14.35,
      change: 5.65,
      payments: [
        { amount: 7.35, tipAmount: 0, tokenAmount: 0 },
        { amount: 7, tipAmount: 1, tokenAmount: 2 },
      ],
    });
    // gebucht: 14.35 Geld inkl. 1.00 Trinkgeld + 2.00 Marken -> Betrag 15.35 ohne Trinkgeld
    expect(settled).toEqual({ amount: 15.35, tip: 1, change: 5.65, tokenValue: 2 });
  });

  test('batch without tokens leaves tokenValue unset', () => {
    const settled = settledFromBatch({ totalPaid: 12.35, change: 0, payments: [{ amount: 12.35 }] });
    expect(settled).toEqual({ amount: 12.35, tip: 0, change: 0, tokenValue: undefined });
  });

  test('create-and-pay: the order of the response carries the booked amounts', () => {
    expect(settledFromOrder({ total: 13.35, tipAmount: 1 })).toEqual({ amount: 12.35, tip: 1 });
    expect(settledFromOrder({ total: '13.35' as unknown as number, tipAmount: '1.00' as unknown as number })).toEqual({
      amount: 12.35,
      tip: 1,
    });
  });
});

test.describe('error reasons', () => {
  test('map to an action', () => {
    expect(payErrorAction('PAYABLE_TOTAL_MISMATCH')).toBe('refresh-total');
    expect(payErrorAction('PAYMENT_TRANSACTION_ALREADY_BOOKED')).toBe('abandon-retry');
    expect(payErrorAction('ORDER_ALREADY_PAID')).toBe('already-paid');
    expect(payErrorAction('SOMETHING_ELSE')).toBe('none');
    expect(payErrorAction(null)).toBe('none');
  });

  test('a mismatch shows params.due: back to the amount before tokens and tip', () => {
    expect(dueFromMismatch(12.35, { tokenValue: 0, tip: 0 })).toBe(12.35);
    expect(dueFromMismatch(8.35, { tokenValue: 5, tip: 1 })).toBe(12.35);
  });

  test('apiErrors texts exist in de and en', () => {
    for (const messages of [de, en]) {
      const apiErrors = messages.apiErrors as Record<string, string>;
      expect(apiErrors.PAYABLE_TOTAL_MISMATCH).toContain('{due}');
      expect(apiErrors.PAYABLE_TOTAL_MISMATCH).toContain('{expected}');
      expect(apiErrors.PAYMENT_TRANSACTION_ALREADY_BOOKED.length).toBeGreaterThan(10);
      expect(apiErrors.AMOUNT_NOT_ON_STEP).toContain('{step}');
    }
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
    // genau die bisherige Rechnung Math.round(x * 100) / 100, auch an Binärgrenzen
    for (const raw of ['1.005', '0.285', '2,675', '1.015', '10.555', '0.1', '3']) {
      const parsed = parseFloat(raw.replace(',', '.'));
      expect(parseCustomTip(raw, EUR_FALLBACK)).toEqual({ tip: Math.round(parsed * 100) / 100, valid: true });
    }
    expect(parseCustomTip('1.005', EUR_FALLBACK).tip).toBe(1);
    expect(parseCustomTip('0.285', EUR_FALLBACK).tip).toBe(0.28);
  });
});

test.describe('displayed amounts and step checks', () => {
  test('displayed payable is step-rounded: CHF 12.33 -> 12.35, EUR unchanged', () => {
    expect(roundedPayable(12.33, CHF)).toBe(12.35);
    expect(roundedPayable(12.32, CHF)).toBe(12.3);
    expect(roundedPayable(12.33, EUR_FALLBACK)).toBe(12.33);
    // offene Bestellungen liegen schon auf dem Schritt: nur der Warenkorb wird gerundet
    expect(displayPayable(12.33, 7.35, CHF)).toBe(19.7);
    expect(displayPayable(0, 7.35, CHF)).toBe(7.35);
  });

  test('a charge stores its order set and due; a retry targets the stored ids even if none look open', () => {
    const started = stampCharge({ method: 'sumup', tip: 0, transactionId: 'TX' }, { orderIds: ['a', 'b'], due: 12.35 });
    expect(started).toMatchObject({ orderIds: ['a', 'b'], payableDue: 12.35 });
    const stored = JSON.parse(JSON.stringify(started));
    // erster Versuch gebucht, Antwort verloren: lokal sind die Bestellungen jetzt bezahlt
    expect(chargeTargetIds(stored, [])).toEqual(['a', 'b']);
    // spätere Stempelung überschreibt nichts (Wiederholung)
    expect(stampCharge(stored, { orderIds: [], due: 0 })).toMatchObject({ orderIds: ['a', 'b'], payableDue: 12.35 });
    // frischer Verkauf ohne gespeicherte IDs: lokale offene Bestellungen
    expect(chargeTargetIds({ method: 'cash', tip: 0 }, ['x'])).toEqual(['x']);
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

test.describe('cart display uses the pay sheet amount', () => {
  const cart = (unitPrice: number, vouchers: number[], pfand = 0) =>
    ({
      items: [
        {
          id: 'i',
          quantity: 1,
          unitPrice,
          refillCount: 0,
          pfandType: pfand > 0 ? { id: 'p', amount: pfand, vatRate: 19 } : null,
        },
      ],
      appliedVouchers: vouchers.map((amount, i) => ({ uid: `v${i}`, id: `v${i}`, name: 'Bon', amount })),
      pfandReturns: [],
    }) as unknown as CartContents;

  test('CHF: voucher larger than an off-step goods value is capped on the step, like the pay sheet', () => {
    const c = cart(4.34, [10]);
    expect(cartDiscount(c, CHF)).toBe(4.3);
    expect(cartDue(c, true, CHF)).toBe(0.05);
    // gleicher Betrag wie das Kassieren-Blatt (ohne und mit offenen Bestellungen)
    expect(cartDue(c, true, CHF)).toBe(checkoutDue({ goods: 4.34, discount: 4.3 }, CHF).due);
    expect(tabDue({ sentOpen: 7.35, goods: 4.34, pfand: 0, discount: cartDiscount(c, CHF) }, CHF)).toBe(
      displayPayable(cartDue(c, true, CHF), 7.35, CHF),
    );
  });

  test('CHF: open tables list shows the same amount', () => {
    const parked = { 'ev:togo': { ...cart(4.34, [10]), context: { kind: 'togo' }, updatedAt: 1 } } as unknown as Record<
      string,
      ParkedCart
    >;
    expect(mergeOpenTables([], parked, 'ev', false, CHF)[0].amount).toBe(0.05);
  });

  test('EUR: exactly the previous cart amount and discount', () => {
    for (const [price, vouchers, pfand] of [
      [4.34, [10], 0],
      [4.34, [1, 0.5], 2],
      [12.1, [], 1.5],
      [0.1, [0.05], 0.2],
    ] as [number, number[], number][]) {
      const c = cart(price, vouchers, pfand);
      for (const chargePfand of [true, false]) {
        expect(cartDue(c, chargePfand, EUR_FALLBACK)).toBe(Math.round(cartPayable(c, chargePfand) * 100) / 100);
      }
      expect(cartDiscount(c, EUR_FALLBACK)).toBe(Math.min(vouchers.reduce((a, b) => a + b, 0), price));
    }
  });
});
