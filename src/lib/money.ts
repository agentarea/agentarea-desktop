/** Amounts of money to read, in whole units of the currency ("dollars"), as AgentArea's costs come. */

/** In place of an amount nobody knows; never a zero. What is free says nothing at all. */
export const PRICE_UNKNOWN = 'price unknown';

function format(amount: number, currency: string | null) {
  const make = (digits?: number) =>
    new Intl.NumberFormat(undefined, {
      ...(currency && { style: 'currency' as const, currency, currencyDisplay: 'narrowSymbol' as const }),
      ...(digits !== undefined && { minimumFractionDigits: digits, maximumFractionDigits: digits }),
    });
  const digits = currency ? (make().resolvedOptions().maximumFractionDigits ?? 2) : 2;
  const least = 10 ** -digits;
  return { fmt: make(Number.isInteger(amount) ? 0 : digits), least, small: make(digits) };
}

/** "$0.42", "$5", "<$0.01". Without a currency the bare number: none is assumed. */
export function price(amount: number, currency: string | null): string {
  try {
    const { fmt, least, small } = format(amount, currency);
    return amount > 0 && amount < least ? `<${small.format(least)}` : fmt.format(amount);
  } catch {
    // Not a currency this system knows.
    return `${price(amount, null)} ${currency}`;
  }
}

/** An amount as the server writes it, a number or a decimal in a string; null for anything else. */
export function amountOf(v: unknown): number | null {
  if (typeof v !== 'number' && (typeof v !== 'string' || !v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 1234567 as "1.2M". */
export const shortCount = (n: number) => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
