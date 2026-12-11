'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { deviceApi } from '@/lib/api-client';
import type { CurrencyDefinition } from '@/lib/money/types';
import { payableState, quoteRequest } from '../utils/checkout-money';
import type { CheckoutTotals } from './use-pos-checkout';

interface PayableDue {
  /** Zahlbetrag (ohne Trinkgeld), den das Kassieren-Blatt zeigt und kassiert. */
  due: number;
  /** Offene Bestellungen, deren Betrag noch fehlt oder nicht geholt werden konnte: nicht kassieren. */
  blocked: boolean;
  error: boolean;
  /** Fehler der Abfrage (für `apiErrorMessage`). */
  errorObject: unknown;
  refetch: () => void;
  /** Bar: die API nannte `params.due` (PAYABLE_TOTAL_MISMATCH) — dieser Betrag gilt jetzt. */
  applyMismatch: (due: number) => void;
}

/**
 * Zahlbetrag fürs Kassieren. Offene Bestellungen: die Kasse rechnet ihn nicht
 * selbst, sondern fragt ihn ab (`POST /device-api/orders/quote`, bucht nichts)
 * und kassiert genau diesen Betrag (Rabatt von hinten verteilt, jede
 * Bestellung neu gerundet). Der Rabatt geht zuerst auf neue Positionen
 * (`discountSplit`), nur der Rest in die Abfrage. Ohne offene Bestellungen
 * rechnet die Kasse lokal (`checkoutTotals`). Gemischt (neue Positionen und
 * offene) ist es eine Schätzung — siehe `payableDue`.
 *
 * Nur mit der Fähigkeit `payment-quote` (`serverQuote`). Ohne sie keine
 * Abfrage: der lokale Betrag (`totals.due`), nie gesperrt — wie bisher.
 */
export function usePayableDue({
  open,
  totals,
  currency,
  serverQuote,
}: {
  open: boolean;
  totals: CheckoutTotals;
  currency: CurrencyDefinition;
  serverQuote: boolean;
}): PayableDue {
  const request = quoteRequest(totals, serverQuote, currency);
  const quote = useQuery({
    queryKey: ['device-pay-quote', request?.orderIds ?? [], request?.discountAmount ?? 0],
    queryFn: () => deviceApi.quoteOrders(request!),
    enabled: open && request !== null,
    // Jede Abfrage ist frisch: ein alter Betrag darf nie kassiert werden.
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const signature = JSON.stringify([totals.openOrderIds, request?.discountAmount ?? 0, totals.goods, totals.pfand, totals.discount]);
  const [override, setOverride] = useState<{ signature: string; due: number } | null>(null);
  useEffect(() => {
    if (!open) setOverride(null);
  }, [open]);
  const activeOverride = override && override.signature === signature ? override.due : null;

  const state = payableState({
    serverQuote,
    totals,
    currency,
    quote: {
      due: quote.data?.data?.due ?? null,
      pending: quote.isPending,
      error: quote.isError,
      fetching: quote.isFetching,
    },
    override: activeOverride,
  });

  return {
    ...state,
    errorObject: quote.error,
    // Ohne Abfrage (keine offenen Bestellungen, API ohne `payment-quote`) nichts holen.
    refetch: () => {
      if (request) void quote.refetch();
    },
    applyMismatch: (due) => setOverride({ signature, due }),
  };
}
