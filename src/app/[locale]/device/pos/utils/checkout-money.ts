import { roundToStep, toCents, isOnStep } from '@/lib/money/rounding';
import type { CurrencyDefinition } from '@/lib/money/types';
import { cartItemsTotal, cartPfandOffset, cartPfandTotal, type CartContents } from '@/stores/cart-store';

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
 * Darf ein Rabatt offene Bestellungen mindern? Nur ohne Rundung (Schritt
 * 0.01, z. B. EUR) — wie bisher. Mit Rundung (CHF 0.05) verteilt die API
 * einen Rabatt über alle Bestellungen und rundet jede neu; ohne Abfrage des
 * Betrags bei der API kann die Kasse das nicht sicher vorausrechnen. Dort
 * mindert ein Rabatt nur die neuen Positionen.
 */
export function discountReachesOpenOrders(currency: StepCurrency): boolean {
  return currency.roundingStep <= 0.01;
}

/**
 * Höchster Rabatt beim Kassieren. Ohne Rundung: neue Positionen plus der
 * rabattierbare Teil der offenen Bestellungen (wie bisher). Mit Rundung: nur
 * der Warenwert der neuen Positionen, auf den Schritt abgerundet — so liegt
 * der Rabatt auf dem Schritt (sonst AMOUNT_NOT_ON_STEP) und bleibt ganz bei
 * der neuen Bestellung.
 */
export function discountLimit(goods: number, sentDiscountable: number, currency: StepCurrency): number {
  if (discountReachesOpenOrders(currency)) return goods + sentDiscountable;
  const stepCents = toCents(currency.roundingStep);
  return fromCents(Math.floor(Math.max(0, toCents(goods)) / stepCents) * stepCents);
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
 * bisher: offen + Warenkorb − Rabatt. Mit Rundung: die offenen Bestellungen
 * liegen schon auf dem Schritt, der Rabatt (`discountLimit`) trifft nur die
 * neue Bestellung — deren Betrag rundet die API wie `checkoutDue`. So ist
 * der Betrag genau der, den die API bucht.
 */
export function tabDue(
  input: { sentOpen: number; goods: number; pfand: number; discount: number },
  currency: CurrencyDefinition,
): number {
  if (discountReachesOpenOrders(currency)) {
    return Math.max(0, Math.round((input.sentOpen + input.goods + input.pfand - input.discount) * 100) / 100);
  }
  const fresh = checkoutDue({ goods: input.goods, pfand: input.pfand, discount: input.discount }, currency).due;
  return fromCents(toCents(input.sentOpen) + toCents(fresh));
}

/**
 * Rabatt bei neuen Positionen plus offenen Bestellungen: die API verteilt von
 * der letzten Bestellung rückwärts, die neue ist die letzte — sie bekommt
 * zuerst (bis zum Warenwert), der Rest geht auf die offenen Bestellungen.
 */
export function discountSplit(discount: number, goods: number, hasNewItems: boolean): { forNew: number; forOpen: number } {
  const forNew = hasNewItems ? Math.min(discount, goods) : 0;
  return { forNew, forOpen: fromCents(toCents(discount) - toCents(forNew)) };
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

/** Eigener Rabatt (Tastatur) muss auf dem Rundungsschritt liegen (sonst 400 AMOUNT_NOT_ON_STEP). */
export function isManualDiscountValid(amount: number, currency: CurrencyDefinition): boolean {
  return isOnStep(amount, currency.roundingStep);
}

/** Erhaltener Barbetrag muss auf dem Rundungsschritt liegen (sonst 400 AMOUNT_NOT_ON_STEP). */
export function isCashReceivedValid(amount: number, currency: CurrencyDefinition): boolean {
  return isOnStep(amount, currency.roundingStep);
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
