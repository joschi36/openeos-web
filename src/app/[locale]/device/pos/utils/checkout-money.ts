import { roundToStep, toCents, isOnStep } from '@/lib/money/rounding';
import type { CurrencyDefinition } from '@/lib/money/types';
import { cartItemsTotal, cartPfandOffset, cartPfandTotal, type CartContents } from '@/stores/cart-store';
import { newChargeRequestId } from './pay-result';
import type { PayResult } from '../components/pay-sheet';
import type { BatchQuoteData } from '@/types/table';

/*
 * Zahlbetrag der Kasse. Den Betrag bucht die API (CHF: auf 0.05 gerundet);
 * die Kasse zeigt und kassiert genau diesen Betrag. Alles Rechnen steht hier
 * (rein, getestet), die React-Teile rufen es nur auf.
 */

const fromCents = (cents: number) => cents / 100;

/** Was die Rechnungen hier von der Währung brauchen: nur den Rundungsschritt. */
export type StepCurrency = Pick<CurrencyDefinition, 'roundingStep'>;

export interface DueParts {
  /** Waren (ohne Pfand). */
  goods: number;
  pfand?: number;
  /** Rabatt (bereits gedeckelt). */
  discount?: number;
  /** Trinkgeld: liegt außerhalb der Rundungsbasis. */
  tip?: number;
}

/**
 * Zahlbetrag einer neuen Bestellung: Waren + Pfand − Rabatt auf den
 * Rundungsschritt der Währung (wie die API beim Anlegen), danach das
 * Trinkgeld. `rounding` = Rundungsbetrag (rund − roh).
 */
export function checkoutDue(parts: DueParts, currency: StepCurrency): { due: number; rounding: number } {
  const baseCents = Math.max(0, toCents(parts.goods) + toCents(parts.pfand ?? 0) - toCents(parts.discount ?? 0));
  const roundedCents = toCents(roundToStep(fromCents(baseCents), currency.roundingStep));
  return {
    due: fromCents(roundedCents + toCents(parts.tip ?? 0)),
    rounding: fromCents(roundedCents - baseCents),
  };
}

/**
 * Darf ein Rabatt offene Bestellungen mindern? Ohne Rundung (Schritt 0.01,
 * z. B. EUR) wie bisher ja. Mit Rundung (CHF 0.05) verteilt die API einen
 * Rabatt über alle Bestellungen und rundet jede neu: dann nur, wenn die Kasse
 * den Betrag bei der API abfragt (`serverQuote`, Fähigkeit `payment-quote`).
 * Ohne Abfrage kann die Kasse das nicht sicher vorausrechnen; dort mindert
 * ein Rabatt nur die neuen Positionen.
 */
export function discountReachesOpenOrders(currency: StepCurrency, serverQuote = false): boolean {
  return currency.roundingStep <= 0.01 || serverQuote;
}

/**
 * Höchster Rabatt beim Kassieren. Ohne Rundung: neue Positionen plus der
 * rabattierbare Teil der offenen Bestellungen (wie bisher). Mit Rundung: auf
 * den Schritt abgerundet (sonst AMOUNT_NOT_ON_STEP) — mit Abfrage der API
 * (`serverQuote`) über neue und offene Positionen, ohne nur über den
 * Warenwert der neuen Positionen (der Rabatt bleibt ganz bei der neuen
 * Bestellung).
 */
export function discountLimit(
  goods: number,
  sentDiscountable: number,
  currency: StepCurrency,
  serverQuote = false,
): number {
  if (currency.roundingStep <= 0.01) return goods + sentDiscountable;
  const reach = discountReachesOpenOrders(currency, serverQuote)
    ? toCents(goods) + toCents(sentDiscountable)
    : toCents(goods);
  const stepCents = toCents(currency.roundingStep);
  return fromCents(Math.floor(Math.max(0, reach) / stepCents) * stepCents);
}

/** Pfand des Warenkorbs nach Verrechnung zurückgegebener Marken (nie negativ); 0 ohne Pfand. */
export function cartNetPfand(cart: CartContents, chargePfand: boolean): number {
  if (!chargePfand) return 0;
  return Math.max(cartPfandTotal(cart.items) - cartPfandOffset(cart.items, cart.pfandReturns).convertedSum, 0);
}

/**
 * Rabatt des Warenkorbs, gedeckelt wie beim Kassieren (`discountLimit`):
 * ohne Rundung (EUR) bis zum Warenwert wie bisher, mit Rundung bis zum auf
 * den Schritt abgerundeten Warenwert.
 */
export function cartDiscount(cart: CartContents, currency: StepCurrency): number {
  const requested = cart.appliedVouchers.reduce((sum, v) => sum + v.amount, 0);
  return Math.min(requested, discountLimit(cartItemsTotal(cart.items), 0, currency));
}

/**
 * Was der Warenkorb kostet (Warenkorb, Kundenanzeige, offene Tische):
 * derselbe Betrag wie im Kassieren-Blatt ohne offene Bestellungen.
 * EUR: Warenwert − Rabatt (nie negativ) + Pfand wie bisher.
 */
export function cartDue(cart: CartContents, chargePfand: boolean, currency: StepCurrency): number {
  return checkoutDue(
    { goods: cartItemsTotal(cart.items), pfand: cartNetPfand(cart, chargePfand), discount: cartDiscount(cart, currency) },
    currency,
  ).due;
}

/**
 * Zahlbetrag mit offenen Bestellungen (ohne Trinkgeld). Ohne Rundung wie
 * bisher: offen + Warenkorb − Rabatt. Mit Rundung ohne Abfrage der API: die
 * offenen Bestellungen liegen schon auf dem Schritt, der Rabatt
 * (`discountLimit`) trifft nur die neue Bestellung — deren Betrag rundet die
 * API wie `checkoutDue`. So ist der Betrag genau der, den die API bucht. Mit
 * Abfrage (`serverQuote`) nur die Schätzung bis zur Antwort (`payableDue`).
 */
export function tabDue(
  input: { sentOpen: number; goods: number; pfand: number; discount: number },
  currency: CurrencyDefinition,
  serverQuote = false,
): number {
  if (discountReachesOpenOrders(currency, serverQuote)) {
    return Math.max(0, Math.round((input.sentOpen + input.goods + input.pfand - input.discount) * 100) / 100);
  }
  const fresh = checkoutDue({ goods: input.goods, pfand: input.pfand, discount: input.discount }, currency).due;
  return fromCents(toCents(input.sentOpen) + toCents(fresh));
}

/**
 * Rabatt bei neuen Positionen plus offenen Bestellungen: die API verteilt von
 * der letzten Bestellung rückwärts, die neue ist die letzte — sie bekommt
 * zuerst (bis zum Warenwert), der Rest geht auf die offenen Bestellungen.
 * Mit Rundung (Schritt > 0.01, CHF) ist der Anteil der neuen Positionen auf
 * den Schritt abgerundet (Warenwert neben dem Schritt, alte Preise): so liegt
 * auch der Rest für die offenen Bestellungen auf dem Schritt (der Rabatt ist
 * es schon, `discountLimit`) und die Abfrage lehnt ihn nicht mit
 * AMOUNT_NOT_ON_STEP ab. Ohne Angabe der Währung und für EUR wie bisher.
 */
export function discountSplit(
  discount: number,
  goods: number,
  hasNewItems: boolean,
  currency?: StepCurrency,
): { forNew: number; forOpen: number } {
  const stepCents = currency && currency.roundingStep > 0.01 ? toCents(currency.roundingStep) : 1;
  const newCap = fromCents(Math.floor(Math.max(0, toCents(goods)) / stepCents) * stepCents);
  const forNew = hasNewItems ? Math.min(discount, stepCents > 1 ? newCap : goods) : 0;
  return { forNew, forOpen: fromCents(toCents(discount) - toCents(forNew)) };
}

export interface PayableInput {
  currency: CurrencyDefinition;
  goods: number;
  pfand: number;
  discount: number;
  hasNewItems: boolean;
  /** `due` der Abfrage für die offenen Bestellungen (ohne Trinkgeld); null: keine/noch keine. */
  quotedOpen: number | null;
  /** Offene Bestellungen vorhanden (Standard: es gibt eine Abfrage). */
  hasOpen?: boolean;
}

/**
 * Zahlbetrag (ohne Trinkgeld) für das Kassieren-Blatt.
 *  - nur neue Positionen: lokal (`checkoutDue`)
 *  - nur offene Bestellungen: genau die Abfrage der API
 *  - gemischt: Abfrage der offenen + `checkoutDue` der neuen Positionen. Das
 *    ist eine Schätzung (die API verteilt einen Rabatt über alle Bestellungen
 *    und rundet jede einzeln); weicht sie ab, gilt der Vertrag der API —
 *    Karte: gebucht und markiert, Bar: PAYABLE_TOTAL_MISMATCH mit `params.due`.
 * `null`, solange die Abfrage fehlt.
 */
export function payableDue(input: PayableInput): number | null {
  const hasOpen = input.hasOpen ?? input.quotedOpen !== null;
  const { forNew } = discountSplit(input.discount, input.goods, input.hasNewItems, input.currency);
  const fresh = input.hasNewItems
    ? checkoutDue({ goods: input.goods, pfand: input.pfand, discount: forNew }, input.currency).due
    : 0;
  if (!hasOpen) return fresh;
  if (input.quotedOpen === null) return null;
  return fromCents(toCents(input.quotedOpen) + toCents(fresh));
}

/**
 * Body der Abfrage `POST /device-api/orders/quote` für die offenen
 * Bestellungen (der Rabatt-Rest nach den neuen Positionen, `discountSplit`).
 * `null`: keine Abfrage — keine offenen Bestellungen oder die API meldet
 * `payment-quote` nicht (`serverQuote`; eine ältere API kennt den Endpunkt nicht).
 */
export function quoteRequest(
  totals: { openOrderIds: string[]; discount: number; goods: number; hasNewItems: boolean },
  serverQuote: boolean,
  currency: StepCurrency,
): BatchQuoteData | null {
  if (!serverQuote || totals.openOrderIds.length === 0) return null;
  const { forOpen } = discountSplit(totals.discount, totals.goods, totals.hasNewItems, currency);
  return { orderIds: totals.openOrderIds, ...(forOpen > 0 ? { discountAmount: forOpen } : {}) };
}

/**
 * Was das Kassieren-Blatt zeigt und ob es kassieren darf. Ohne Abfrage der
 * API (`serverQuote` aus): der lokal gerechnete Betrag (`totals.due`), nie
 * gesperrt — wie bisher. Mit Abfrage: ein Betrag der API (`override` nach
 * PAYABLE_TOTAL_MISMATCH) geht vor, sonst `payableDue`; solange die Abfrage
 * läuft oder scheiterte, eine gerundete Schätzung, gesperrt.
 */
export function payableState(input: {
  serverQuote: boolean;
  totals: { due: number; goods: number; pfand: number; discount: number; hasNewItems: boolean; openOrderIds: string[] };
  currency: CurrencyDefinition;
  quote: { due: number | null; pending: boolean; error: boolean; fetching: boolean };
  override: number | null;
}): { due: number; blocked: boolean; error: boolean } {
  const { serverQuote, totals, currency, quote, override } = input;
  if (!serverQuote) return { due: totals.due, blocked: false, error: false };
  const hasOpen = totals.openOrderIds.length > 0;
  const computed = payableDue({
    currency,
    goods: totals.goods,
    pfand: totals.pfand,
    discount: totals.discount,
    hasNewItems: totals.hasNewItems,
    quotedOpen: hasOpen ? quote.due : null,
    hasOpen,
  });
  return {
    // Solange die Abfrage läuft, nur eine gerundete Schätzung (nicht kassierbar: `blocked`);
    // nie der ungerundete lokale Betrag.
    due: override ?? computed ?? roundedPayable(totals.due, currency),
    blocked: hasOpen && override === null && (quote.pending || quote.error || quote.fetching),
    error: hasOpen && override === null && quote.error,
  };
}

/**
 * Ergebnis des Kassieren-Blatts für die Belastung. Mit `payment-quote`
 * (`serverQuote`): `expectedTotal` (der angezeigte Betrag), Bestellungen und
 * Zahlbetrag der Belastung (`stampCharge`) und die `requestId` — bei
 * „Erneut speichern“ die des ersten Versuchs. Ohne: unverändert wie bisher
 * (keine neuen Felder, keine Kennung).
 */
export function prepareCharge(
  result: PayResult,
  charge: { serverQuote: boolean; due: number; orderIds?: string[]; pendingRequestId: string | null },
  make: () => string = newChargeRequestId,
): PayResult {
  if (!charge.serverQuote) return result;
  const withTotal = stampCharge(
    {
      ...result,
      expectedTotal:
        result.expectedTotal ?? expectedTotalOf({ due: charge.due, tip: result.tip, tokenValue: result.tokenValue ?? 0 }),
    },
    { orderIds: charge.orderIds, due: charge.due },
  );
  return withChargeRequestId(withTotal, charge.pendingRequestId, make);
}

/**
 * `expectedTotal`: was die Zahlart kassiert (die API vergleicht ihn mit
 * dem Geld nach den Marken, inkl. Trinkgeld).
 */
export function expectedTotalOf({ due, tip, tokenValue }: { due: number; tip: number; tokenValue: number }): number {
  return fromCents(Math.max(0, toCents(due) + toCents(tip) - toCents(tokenValue)));
}

/** Betrag, den Kassierer und Gast sehen: auf den Rundungsschritt der Währung gerundet (CHF 0.05, EUR unverändert). */
export function roundedPayable(amount: number, currency: CurrencyDefinition): number {
  return roundToStep(amount, currency.roundingStep);
}

/** Anzeige „zu zahlen“: Warenkorb gerundet, offene Bestellungen (liegen schon auf dem Schritt) dazu. */
export function displayPayable(cartPart: number, openAmount: number, currency: CurrencyDefinition): number {
  return fromCents(toCents(roundedPayable(cartPart, currency)) + toCents(openAmount));
}

/**
 * Regeln des Teilzahlungs-Blatts. Nur mit Rundung (Schritt > 0.01, CHF):
 * kein Trinkgeld auf der Karte (die API bucht bei Teilzahlungen keins), eine
 * Bestellung mit Teil 0 sperrt das Kassieren (die API lehnt sie ab), und
 * „Auswahl löschen“ geht, sobald etwas gewählt ist (auch bei Teil 0). Ohne
 * Rundung (EUR) wie bisher: Trinkgeld angeboten, keine Sperre, löschen ab
 * einem Betrag über 0.
 */
export function splitSheetRules(
  input: { parts: number[]; selectedTotal: number; hasSelection: boolean },
  currency: CurrencyDefinition,
): { allowTip: boolean; hasZeroPart: boolean; canClear: boolean } {
  if (currency.roundingStep <= 0.01) {
    return { allowTip: true, hasZeroPart: false, canClear: input.selectedTotal > 0 };
  }
  return {
    allowTip: false,
    hasZeroPart: input.parts.some((part) => part < 0.01),
    canClear: input.hasSelection,
  };
}

/**
 * Beim Start einer Belastung festhalten, was belastet wird (Bestellungen und
 * Betrag). Das Ergebnis liegt bei Fehlern im sessionStorage; „Erneut
 * speichern“ bucht damit dieselben Bestellungen, auch wenn sie lokal nach dem
 * ersten (gebuchten, aber unbeantworteten) Versuch nicht mehr offen aussehen.
 * Schon Gestempeltes bleibt.
 */
export function stampCharge(result: PayResult, charge: { orderIds?: string[]; due: number }): PayResult {
  const orderIds = result.orderIds ?? charge.orderIds;
  return {
    ...result,
    ...(orderIds ? { orderIds } : {}),
    payableDue: result.payableDue ?? charge.due,
  };
}

/** Bestellungen, die kassiert werden: die gespeicherten der Belastung, sonst die lokal offenen. */
export function chargeTargetIds(result: PayResult, localOpenIds: string[]): string[] {
  return result.orderIds ?? localOpenIds;
}

/** Eigener Rabatt (Tastatur) muss auf dem Rundungsschritt liegen (sonst 400 AMOUNT_NOT_ON_STEP). */
export function isManualDiscountValid(amount: number, currency: CurrencyDefinition): boolean {
  return isOnStep(amount, currency.roundingStep);
}

/** Erhaltener Barbetrag muss auf dem Rundungsschritt liegen (sonst 400 AMOUNT_NOT_ON_STEP). */
export function isCashReceivedValid(amount: number, currency: CurrencyDefinition): boolean {
  return isOnStep(amount, currency.roundingStep);
}

/** Kennung der Belastung: neu, wenn weder das Ergebnis (Wiederholung) noch ein offener Versuch eine hat. */
export function withChargeRequestId(
  result: PayResult,
  pending: string | null,
  make: () => string = newChargeRequestId,
): PayResult {
  return { ...result, requestId: result.requestId ?? pending ?? make() };
}

/**
 * Zahlung bei „Bestellung anlegen und bezahlen“: nur `expectedTotal`, keine
 * `requestId` (die API lehnt unbekannte Felder ab; ihre Idempotenz ist die
 * `clientRequestId` der Bestellung).
 */
export function createAndPayFields<T extends { requestId?: string }>(fields: T): Omit<T, 'requestId'> {
  const rest: { requestId?: string } = { ...fields };
  delete rest.requestId;
  return rest as Omit<T, 'requestId'>;
}

export interface SettledAmounts {
  amount: number;
  tip: number;
  change: number;
  tokenValue: number | undefined;
}

/**
 * Gebuchte Beträge aus der Antwort einer Sammelzahlung (Wiederholung):
 * `totalPaid` ist das Geld inkl. Trinkgeld, die Marken kommen dazu.
 */
export function settledFromBatch(response: {
  totalPaid: number;
  change: number;
  payments: Array<{ amount?: number | string; tipAmount?: number | string; tokenAmount?: number | string }>;
}): SettledAmounts {
  const sum = (pick: (p: (typeof response.payments)[number]) => number | string | undefined) =>
    response.payments.reduce((acc, p) => acc + toCents(Number(pick(p) ?? 0)), 0);
  const tipCents = sum((p) => p.tipAmount);
  const tokenCents = sum((p) => p.tokenAmount);
  return {
    amount: fromCents(toCents(response.totalPaid) - tipCents + tokenCents),
    tip: fromCents(tipCents),
    change: response.change,
    tokenValue: tokenCents > 0 ? fromCents(tokenCents) : undefined,
  };
}

/** Gebuchte Beträge einer neu angelegten Bestellung (Wiederholung, `paymentReplayed`). */
export function settledFromOrder(order: { total: number | string; tipAmount?: number | string | null }): {
  amount: number;
  tip: number;
} {
  const tipCents = toCents(Number(order.tipAmount ?? 0));
  return { amount: fromCents(toCents(Number(order.total)) - tipCents), tip: fromCents(tipCents) };
}

/**
 * Rundung fürs Abschluss-Blatt (vorzeichenbehaftet): neue Bestellung = der
 * gebuchte Wert der Antwort (`booked`), sonst die lokale Schätzung
 * (`checkoutDue(...).rounding`); dazu die Rundung der mitbezahlten Bestellungen.
 */
export function doneRounding(input: {
  fresh: number;
  booked?: number | string | null;
  open: Array<number | string | null | undefined>;
}): number {
  const fresh = input.booked === undefined || input.booked === null ? input.fresh : Number(input.booked);
  return fromCents(input.open.reduce<number>((acc, v) => acc + toCents(Number(v ?? 0)), toCents(fresh)));
}

type RoundedOrder = { id: string; roundingAmount?: number | string | null };

/**
 * Rundung der mitbezahlten offenen Bestellungen: die Antwort der Zahlung
 * (die API rundet beim Verteilen eines Rabatts jede Bestellung neu) hat
 * Vorrang vor den Bestellungen vor der Zahlung. `excludeId` = die neue
 * Bestellung (deren Wert kommt gesondert). Ohne Antwort-Bestellungen
 * (Anlage mit Zahlung): Stand vor der Zahlung — dann bleibt es eine Schätzung.
 */
export function openRoundingOf(input: {
  response: RoundedOrder[];
  local: RoundedOrder[];
  localIds: string[];
  excludeId?: string;
}): Array<number | string | null | undefined> {
  if (input.response.length > 0) {
    return input.response.filter((o) => o.id !== input.excludeId).map((o) => o.roundingAmount);
  }
  return input.local.filter((o) => input.localIds.includes(o.id)).map((o) => o.roundingAmount);
}

export type PayErrorAction = 'refresh-total' | 'abandon-retry' | 'already-paid' | 'none';

/** Was die kassierende Stelle nach einem API-Fehler tut. */
export function payErrorAction(reason: string | null): PayErrorAction {
  switch (reason) {
    case 'PAYABLE_TOTAL_MISMATCH':
      return 'refresh-total';
    case 'PAYMENT_TRANSACTION_ALREADY_BOOKED':
      return 'abandon-retry';
    case 'ORDER_ALREADY_PAID':
      return 'already-paid';
    default:
      return 'none';
  }
}

/**
 * `params.due` der API ist das Geld der Zahlart (nach Marken, inkl.
 * Trinkgeld); das Blatt zeigt den Betrag davor.
 */
export function dueFromMismatch(paramsDue: number, { tokenValue, tip }: { tokenValue: number; tip: number }): number {
  return fromCents(toCents(paramsDue) + toCents(tokenValue) - toCents(tip));
}

/**
 * Eigenes Trinkgeld: leer/ungültig/negativ = 0 (gültig); sonst muss der
 * Betrag auf dem Rundungsschritt liegen (CHF 0.05), sonst `valid: false`
 * (die Kasse zeigt AMOUNT_NOT_ON_STEP und startet nicht).
 */
export function parseCustomTip(raw: string, currency: CurrencyDefinition): { tip: number; valid: boolean } {
  const parsed = parseFloat(raw.replace(',', '.'));
  if (!Number.isFinite(parsed) || parsed <= 0) return { tip: 0, valid: true };
  // Ohne Rundung (EUR) genau wie bisher auf Cent.
  if (currency.roundingStep <= 0.01) return { tip: Math.round(parsed * 100) / 100, valid: true };
  if (!isOnStep(parsed, currency.roundingStep)) return { tip: 0, valid: false };
  return { tip: roundToStep(parsed, currency.roundingStep), valid: true };
}
