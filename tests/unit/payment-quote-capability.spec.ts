import { expect, test } from '@playwright/test';

import {
  createAndPayFields,
  payableState,
  prepareCharge,
  quoteRequest,
} from '@/app/[locale]/device/pos/utils/checkout-money';
import { batchPaymentFields } from '@/app/[locale]/device/pos/utils/pay-result';
import type { PayResult } from '@/app/[locale]/device/pos/components/pay-sheet';
import { hasCapability } from '@/lib/api-capabilities';
import { deviceApi } from '@/lib/api-client';
import { deviceTablesApi } from '@/lib/device-tables-api';
import { EUR_FALLBACK } from '@/lib/money/currencies';
import type { CurrencyDefinition } from '@/lib/money/types';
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
    expect(quoteRequest(totals, false)).toBeNull();
    const { calls, restore } = mockFetch();
    try {
      const request = quoteRequest(totals, false);
      if (request) await deviceApi.quoteOrders(request);
    } finally {
      restore();
    }
    expect(calls).toHaveLength(0);
  });

  test('with the capability: only with open orders, the discount rest goes into the quote', async () => {
    expect(quoteRequest({ ...totals, openOrderIds: [] }, true)).toBeNull();
    expect(quoteRequest({ ...totals, discount: 3 }, true)).toEqual({ orderIds: ['o-1', 'o-2'] });
    const { calls, restore } = mockFetch({ data: { orders: [], due: 7.35, tip: 0, tokenAmount: 0, currency: 'CHF' } });
    try {
      const request = quoteRequest(totals, true);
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

test.describe('order list review', () => {
  test('filter, tile and badge only with the capability and not in order-only mode', () => {
    expect(orderReviewVisible({ capable: true, orderOnly: false })).toBe(true);
    expect(orderReviewVisible({ capable: false, orderOnly: false })).toBe(false);
    expect(orderReviewVisible({ capable: true, orderOnly: true })).toBe(false);
  });
});
