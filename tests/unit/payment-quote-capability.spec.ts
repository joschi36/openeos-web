import { expect, test } from '@playwright/test';

import {
  chargeTargetIds,
  createAndPayFields,
  discountLimit,
  discountReachesOpenOrders,
  discountSplit,
  payableState,
  prepareCharge,
  quoteRequest,
  tabDue,
} from '@/app/[locale]/device/pos/utils/checkout-money';
import { batchPaymentFields } from '@/app/[locale]/device/pos/utils/pay-result';
import { billOf } from '@/app/[locale]/device/pos/utils/tables';
import type { PayResult } from '@/app/[locale]/device/pos/components/pay-sheet';
import { hasCapability } from '@/lib/api-capabilities';
import { deviceApi } from '@/lib/api-client';
import { deviceTablesApi } from '@/lib/device-tables-api';
import { EUR_FALLBACK } from '@/lib/money/currencies';
import { isOnStep } from '@/lib/money/rounding';
import type { CurrencyDefinition } from '@/lib/money/types';
import type { Order } from '@/types/order';
import type { PaymentsBatchResponse } from '@/types/table';
import { orderReviewVisible } from '@/utils/order-history';

/*
 * Abfrage des Zahlbetrags, expectedTotal, requestId und Prüfhinweise nur mit
 * der Fähigkeit `payment-quote`. Eine API ohne sie (oder ein Rollback dorthin)
 * lehnt unbekannte Felder mit 400 ab und kennt `/device-api/orders/quote`
 * nicht: die Kasse kassiert dann den lokal gerechneten Betrag und sendet die
 * Zahlung genau wie vorher.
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

type Call = { url: string; init: RequestInit };

function mockFetch(response: unknown = { data: {} }) {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(response), { status: 200 });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

const bodyOf = (call: Call) => JSON.parse(String(call.init.body));

/** Ergebnis des Kassieren-Blatts, wie es nach einem Versuch mit der Fähigkeit im sessionStorage liegt. */
const storedWithIds: PayResult = {
  method: 'sumup',
  tip: 1,
  transactionId: 'TX-1',
  requestId: 'req-1',
  expectedTotal: 13.35,
  orderIds: ['o-1'],
  payableDue: 12.35,
};

test.describe('capability', () => {
  test('payment-quote counts only when listed', () => {
    expect(hasCapability({ capabilities: ['currency', 'tax-rates', 'rounding', 'payment-quote'] }, 'payment-quote')).toBe(true);
    expect(hasCapability({ capabilities: ['currency', 'tax-rates', 'rounding'] }, 'payment-quote')).toBe(false);
    expect(hasCapability({}, 'payment-quote')).toBe(false);
    expect(hasCapability(null, 'payment-quote')).toBe(false);
  });
});

test.describe('charge result of the pay sheet', () => {
  test('without the capability it stays exactly as before: no new fields, no id', () => {
    let made = 0;
    const base: PayResult = { method: 'cash', tip: 0, amountReceived: 20 };
    const result = prepareCharge(
      base,
      { serverQuote: false, due: 12.35, orderIds: ['o-1'], pendingRequestId: 'pending' },
      () => `id-${++made}`,
    );
    expect(result).toEqual(base);
    expect(made).toBe(0);
  });

  test('with the capability: expectedTotal, order set, due and a new requestId', () => {
    const result = prepareCharge(
      { method: 'card', tip: 1, tokenValue: 2 },
      { serverQuote: true, due: 12.35, orderIds: ['o-1', 'o-2'], pendingRequestId: null },
      () => 'id-1',
    );
    expect(result).toEqual({
      method: 'card',
      tip: 1,
      tokenValue: 2,
      expectedTotal: 11.35,
      orderIds: ['o-1', 'o-2'],
      payableDue: 12.35,
      requestId: 'id-1',
    });
  });

  test('with the capability a retry keeps the stored id and amounts', () => {
    const retry = prepareCharge(
      storedWithIds,
      { serverQuote: true, due: 99, orderIds: ['other'], pendingRequestId: null },
      () => 'new-id',
    );
    expect(retry).toEqual(storedWithIds);
  });
});

test.describe('batch payment body', () => {
  test('without the capability: no requestId and no expectedTotal, even from a stored result', () => {
    expect(batchPaymentFields(storedWithIds, { serverQuote: false })).toEqual({
      paymentMethod: 'sumup_terminal',
      tipAmount: 1,
      providerTransactionId: 'TX-1',
    });
    // ohne Angabe: wie ohne Fähigkeit
    expect(batchPaymentFields(storedWithIds)).toEqual(batchPaymentFields(storedWithIds, { serverQuote: false }));
  });

  test('with the capability: requestId and expectedTotal', () => {
    expect(batchPaymentFields(storedWithIds, { serverQuote: true })).toEqual({
      paymentMethod: 'sumup_terminal',
      requestId: 'req-1',
      expectedTotal: 13.35,
      tipAmount: 1,
      providerTransactionId: 'TX-1',
    });
  });

  test('POST /device-api/payments/batch without the capability sends the previous body', async () => {
    const { calls, restore } = mockFetch();
    try {
      const result = prepareCharge(
        { method: 'cash', tip: 0, amountReceived: 20 },
        { serverQuote: false, due: 12.35, orderIds: ['o-1'], pendingRequestId: null },
      );
      await deviceTablesApi.payBatch({ orderIds: ['o-1'], ...batchPaymentFields(result, { serverQuote: false }) });
    } finally {
      restore();
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(/\/device-api\/payments\/batch$/);
    expect(bodyOf(calls[0])).toEqual({ orderIds: ['o-1'], paymentMethod: 'cash', amountReceived: 20 });
  });

  test('POST /device-api/payments/batch with the capability carries requestId and expectedTotal', async () => {
    const { calls, restore } = mockFetch();
    try {
      const result = prepareCharge(
        { method: 'cash', tip: 0, amountReceived: 20 },
        { serverQuote: true, due: 12.35, orderIds: ['o-1'], pendingRequestId: null },
        () => 'req-9',
      );
      await deviceTablesApi.payBatch({ orderIds: ['o-1'], ...batchPaymentFields(result, { serverQuote: true }) });
    } finally {
      restore();
    }
    expect(bodyOf(calls[0])).toEqual({
      orderIds: ['o-1'],
      paymentMethod: 'cash',
      requestId: 'req-9',
      expectedTotal: 12.35,
      amountReceived: 20,
    });
  });
});

test.describe('open orders sheet: retry of a charge', () => {
  // Wie das Blatt „Offene Bestellungen“ die Sammelzahlung baut.
  const sheetBody = (result: PayResult, selectedIds: string[], serverQuote: boolean) => ({
    orderIds: chargeTargetIds(result, selectedIds),
    ...batchPaymentFields(result, { serverQuote }),
  });

  test('with the capability "Erneut speichern" books the charged orders, not the (now empty) selection', async () => {
    const charged = prepareCharge(
      { method: 'sumup', tip: 0, transactionId: 'TX-9' },
      { serverQuote: true, due: 14.7, orderIds: ['o-1', 'o-2'], pendingRequestId: null },
      () => 'req-9',
    );
    // gebucht, Antwort verloren: nach dem Neuladen fehlen beide in der Auswahl
    const { calls, restore } = mockFetch();
    try {
      await deviceTablesApi.payBatch(sheetBody(charged, [], true));
    } finally {
      restore();
    }
    expect(bodyOf(calls[0])).toEqual({
      orderIds: ['o-1', 'o-2'],
      paymentMethod: 'sumup_terminal',
      requestId: 'req-9',
      expectedTotal: 14.7,
      providerTransactionId: 'TX-9',
    });
  });

  test('without the capability the body is the previous one: the selected orders', async () => {
    const result = prepareCharge(
      { method: 'cash', tip: 0, amountReceived: 20 },
      { serverQuote: false, due: 14.7, orderIds: ['o-1', 'o-2'], pendingRequestId: null },
    );
    const { calls, restore } = mockFetch();
    try {
      await deviceTablesApi.payBatch(sheetBody(result, ['o-1', 'o-2'], false));
    } finally {
      restore();
    }
    expect(bodyOf(calls[0])).toEqual({ orderIds: ['o-1', 'o-2'], paymentMethod: 'cash', amountReceived: 20 });
  });
});

test.describe('batch payment answer', () => {
  test('an API without the capability answers without replayed: not a replay', () => {
    const older: PaymentsBatchResponse = { orders: [], payments: [], totalPaid: 12.35, change: 0 };
    expect(older.replayed).toBeUndefined();
    expect(older.replayed === true).toBe(false);
  });
});

test.describe('create-and-pay body', () => {
  test('POST /device-api/orders without the capability: payment as before, no expectedTotal', async () => {
    const { calls, restore } = mockFetch();
    try {
      await deviceApi.createOrder({
        eventId: 'e-1',
        items: [],
        payment: createAndPayFields(batchPaymentFields(storedWithIds, { serverQuote: false })),
      });
    } finally {
      restore();
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(/\/device-api\/orders$/);
    expect(bodyOf(calls[0]).payment).toEqual({ paymentMethod: 'sumup_terminal', tipAmount: 1, providerTransactionId: 'TX-1' });
  });

  test('POST /device-api/orders with the capability: expectedTotal, never requestId', async () => {
    const { calls, restore } = mockFetch();
    try {
      await deviceApi.createOrder({
        eventId: 'e-1',
        items: [],
        payment: createAndPayFields(batchPaymentFields(storedWithIds, { serverQuote: true })),
      });
    } finally {
      restore();
    }
    const payment = bodyOf(calls[0]).payment;
    expect(payment).toEqual({
      paymentMethod: 'sumup_terminal',
      expectedTotal: 13.35,
      tipAmount: 1,
      providerTransactionId: 'TX-1',
    });
  });
});

test.describe('quote of open orders', () => {
  const totals = { openOrderIds: ['o-1', 'o-2'], discount: 12, goods: 10, hasNewItems: true };

  test('without the capability nothing is requested', async () => {
    expect(quoteRequest(totals, false, EUR_FALLBACK)).toBeNull();
    const { calls, restore } = mockFetch();
    try {
      const request = quoteRequest(totals, false, EUR_FALLBACK);
      if (request) await deviceApi.quoteOrders(request);
    } finally {
      restore();
    }
    expect(calls).toHaveLength(0);
  });

  test('with the capability: only with open orders, the discount rest goes into the quote', async () => {
    expect(quoteRequest({ ...totals, openOrderIds: [] }, true, EUR_FALLBACK)).toBeNull();
    expect(quoteRequest({ ...totals, discount: 3 }, true, EUR_FALLBACK)).toEqual({ orderIds: ['o-1', 'o-2'] });
    const { calls, restore } = mockFetch({ data: { orders: [], due: 7.35, tip: 0, tokenAmount: 0, currency: 'CHF' } });
    try {
      const request = quoteRequest(totals, true, EUR_FALLBACK);
      if (request) await deviceApi.quoteOrders(request);
    } finally {
      restore();
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(/\/device-api\/orders\/quote$/);
    expect(bodyOf(calls[0])).toEqual({ orderIds: ['o-1', 'o-2'], discountAmount: 2 });
  });

  test('without the capability the sheet shows the local amount and is never blocked', () => {
    const state = payableState({
      serverQuote: false,
      totals: { due: 19.68, goods: 12.33, pfand: 0, discount: 0, hasNewItems: true, openOrderIds: ['o-1'] },
      currency: EUR_FALLBACK,
      quote: { due: null, pending: true, error: false, fetching: false },
      override: null,
    });
    expect(state).toEqual({ due: 19.68, blocked: false, error: false });
  });

  test('with the capability the sheet waits for the quote, then charges it', () => {
    const totals = { due: 19.68, goods: 12.33, pfand: 0, discount: 0, hasNewItems: true, openOrderIds: ['o-1'] };
    const pending = payableState({
      serverQuote: true,
      totals,
      currency: CHF,
      quote: { due: null, pending: true, error: false, fetching: true },
      override: null,
    });
    expect(pending).toEqual({ due: 19.7, blocked: true, error: false });
    const failed = payableState({
      serverQuote: true,
      totals,
      currency: CHF,
      quote: { due: null, pending: false, error: true, fetching: false },
      override: null,
    });
    expect(failed).toEqual({ due: 19.7, blocked: true, error: true });
    const quoted = payableState({
      serverQuote: true,
      totals,
      currency: CHF,
      quote: { due: 7.4, pending: false, error: false, fetching: false },
      override: null,
    });
    // 7.40 (Abfrage) + 12.35 (neue Positionen, gerundet)
    expect(quoted).toEqual({ due: 19.75, blocked: false, error: false });
    // PAYABLE_TOTAL_MISMATCH: der Betrag der API gilt
    const overridden = payableState({
      serverQuote: true,
      totals,
      currency: CHF,
      quote: { due: 7.4, pending: false, error: false, fetching: false },
      override: 19.8,
    });
    expect(overridden).toEqual({ due: 19.8, blocked: false, error: false });
  });
});

test.describe('discount at the till with rounding', () => {
  test('EUR: a discount reaches open orders with and without the quote, same cap', () => {
    expect(discountReachesOpenOrders(EUR_FALLBACK, false)).toBe(true);
    expect(discountReachesOpenOrders(EUR_FALLBACK, true)).toBe(true);
    expect(discountLimit(4.33, 7.35, EUR_FALLBACK, false)).toBe(11.68);
    expect(discountLimit(4.33, 7.35, EUR_FALLBACK, true)).toBe(11.68);
  });

  test('CHF without the quote: only the new items, capped on the step', () => {
    expect(discountReachesOpenOrders(CHF, false)).toBe(false);
    expect(discountLimit(4.33, 7.35, CHF, false)).toBe(4.3);
    expect(discountLimit(0, 7.35, CHF, false)).toBe(0);
  });

  test('CHF with the quote: new items and open orders, still on the step', () => {
    expect(discountReachesOpenOrders(CHF, true)).toBe(true);
    expect(discountLimit(4.35, 7.35, CHF, true)).toBe(11.7);
    expect(discountLimit(4.33, 7.35, CHF, true)).toBe(11.65);
    expect(discountLimit(0, 7.35, CHF, true)).toBe(7.35);
  });

  test('CHF with the quote: the local amount is only the estimate until the quote answers', () => {
    // wie vorher offen + Warenkorb − Rabatt; den Betrag nennt die Abfrage
    expect(tabDue({ sentOpen: 7.35, goods: 4.33, pfand: 0, discount: 6 }, CHF, true)).toBe(5.68);
    expect(tabDue({ sentOpen: 7.35, goods: 4.33, pfand: 0, discount: 2 }, CHF, false)).toBe(9.7);
  });
});

test.describe('open orders with a discount', () => {
  // offene Bestellung 7.35, neue Positionen 4.35, Gutschein 10.00
  const bill = billOf([
    {
      id: 'o-1',
      createdAt: '2026-12-01T12:00:00Z',
      subtotal: 7.35,
      total: 7.35,
      paidAmount: 0,
      discountAmount: 0,
    },
  ] as unknown as Order[]);
  const totalsWith = (currency: CurrencyDefinition, serverQuote: boolean, goods = 4.35) => {
    const discount = Math.min(10, discountLimit(goods, bill.sentDiscountable, currency, serverQuote));
    return {
      discount,
      due: tabDue({ sentOpen: bill.sentOpen, goods, pfand: 0, discount }, currency, serverQuote),
      request: quoteRequest({ openOrderIds: bill.openOrderIds, discount, goods, hasNewItems: true }, serverQuote, currency),
    };
  };

  test('CHF without the quote: the discount stops at the new items, no quote', () => {
    expect(totalsWith(CHF, false)).toEqual({ discount: 4.35, due: 7.35, request: null });
  });

  test('CHF with the quote: the discount also reaches the open order, the rest goes into the quote', () => {
    expect(totalsWith(CHF, true)).toEqual({
      discount: 10,
      due: 1.7,
      request: { orderIds: ['o-1'], discountAmount: 5.65 },
    });
  });

  test('EUR: discount and amount are the same with and without the quote', () => {
    const without = totalsWith(EUR_FALLBACK, false);
    const withQuote = totalsWith(EUR_FALLBACK, true);
    expect(without).toEqual({ discount: 10, due: 1.7, request: null });
    expect({ ...withQuote, request: null }).toEqual(without);
  });

  test('CHF with the quote, new items off the step (old price 4.34): the quote body stays on the step', async () => {
    const totals = totalsWith(CHF, true, 4.34);
    // Rabatt auf 11.65 gedeckelt -> 10.00; neue Positionen 4.30 (abgerundet), Rest 5.70 in die Abfrage
    expect(totals.discount).toBe(10);
    expect(discountSplit(10, 4.34, true, CHF)).toEqual({ forNew: 4.3, forOpen: 5.7 });
    expect(totals.request).toEqual({ orderIds: ['o-1'], discountAmount: 5.7 });
    const { calls, restore } = mockFetch({ data: { orders: [], due: 1.65, tip: 0, tokenAmount: 0, currency: 'CHF' } });
    try {
      if (totals.request) await deviceApi.quoteOrders(totals.request);
    } finally {
      restore();
    }
    expect(calls).toHaveLength(1);
    const body = bodyOf(calls[0]);
    expect(body).toEqual({ orderIds: ['o-1'], discountAmount: 5.7 });
    expect(isOnStep(body.discountAmount, CHF.roundingStep)).toBe(true);
  });

  test('EUR with the quote, the same goods: the new items take the discount to the cent, as before', () => {
    expect(discountSplit(10, 4.34, true, EUR_FALLBACK)).toEqual({ forNew: 4.34, forOpen: 5.66 });
    expect(discountSplit(10, 4.34, true, EUR_FALLBACK)).toEqual(discountSplit(10, 4.34, true));
    expect(totalsWith(EUR_FALLBACK, true, 4.34).request).toEqual({ orderIds: ['o-1'], discountAmount: 5.66 });
  });
});

test.describe('order list review', () => {
  test('filter, tile and badge only with the capability and not in order-only mode', () => {
    expect(orderReviewVisible({ capable: true, orderOnly: false })).toBe(true);
    expect(orderReviewVisible({ capable: false, orderOnly: false })).toBe(false);
    expect(orderReviewVisible({ capable: true, orderOnly: true })).toBe(false);
  });
});
