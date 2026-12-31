'use client';

import { digitsOf, type BusinessProfile, type Person } from '@nexus/contracts';
import { useResource } from './api';
import { useLive } from './live';

/** Un recurso del CRM, que se vuelve a leer cuando alguien cambia algo. */
export function useCrm<T>(path: string, everyMs?: number) {
  const resource = useResource<T>(path, everyMs);
  useLive((changed) => {
    if (changed === null || changed === 'crm') void resource.reload();
  });
  return resource;
}

export const useCurrency = () => useResource<BusinessProfile>('/settings/business').data?.currency;
export const useTeam = () => useResource<Person[]>('/conversations/team').data;

/** El importe como se escribiría a mano. */
export const amountText = (minor: number | null, currency: string) =>
  minor === null ? '' : (minor / 10 ** digitsOf(currency)).toFixed(digitsOf(currency));

/** Fecha y hora local, como la pide el campo del navegador. */
export const localTime = (iso: string) => {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
