import { roundToStep, toCents, isOnStep } from '@/lib/money/rounding';
import type { CurrencyDefinition } from '@/lib/money/types';

/*
 * Zahlbetrag der Kasse. Den Betrag bucht die API (CHF: auf 0.05 gerundet);
 * die Kasse zeigt und kassiert genau diesen Betrag. Alles Rechnen steht hier
 * (rein, getestet), die React-Teile rufen es nur auf.
 */

const fromCents = (cents: number) => cents / 100;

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
export function checkoutDue(parts: DueParts, currency: CurrencyDefinition): { due: number; rounding: number } {
  const baseCents = Math.max(0, toCents(parts.goods) + toCents(parts.pfand ?? 0) - toCents(parts.discount ?? 0));
  const roundedCents = toCents(roundToStep(fromCents(baseCents), currency.roundingStep));
  return {
    due: fromCents(roundedCents + toCents(parts.tip ?? 0)),
    rounding: fromCents(roundedCents - baseCents),
  };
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

/** Eigener Rabatt (Tastatur) muss auf dem Rundungsschritt liegen (sonst 400 AMOUNT_NOT_ON_STEP bei der Abfrage). */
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
  if (!isOnStep(parsed, currency.roundingStep)) return { tip: 0, valid: false };
  return { tip: roundToStep(parsed, currency.roundingStep), valid: true };
}
