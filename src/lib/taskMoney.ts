/**
 * What agents cost, in the workspace's billing currency, written as the web app
 * writes it. Amounts come from the server; one it doesn't know is said to be
 * unknown and never shown as nothing.
 */
import { apiRequest } from './api';
import { price } from './money';
import { lastKnown, readAgain, useLastKnown } from './lastKnown';
import { useEffect } from 'react';

/** As everywhere else in the app; without its currency a number could be taken for another one's. */
export const formatMoney = (amount: number, currency: string | null): string => (currency ? price(amount, currency) : `¤${price(amount, null)}`);

const NAME = 'currency';
async function readCurrency(): Promise<{ code: string }> {
  const res = await apiRequest('/v1/pricing/currency');
  if (!res.ok) throw new Error(`the currency failed to load (${res.status})`);
  const { currency } = await res.json();
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw new Error('the server named no currency');
  return { code: currency };
}

/** The server's billing currency; null until it is known. */
export function useCurrency(connected: boolean): string | null {
  useEffect(() => {
    if (connected && !lastKnown(NAME, '')) readAgain(NAME, '', readCurrency).catch((e) => console.warn('loading the currency failed:', e));
  }, [connected]);
  return useLastKnown<{ code: string }>(NAME, '')?.code ?? null;
}
