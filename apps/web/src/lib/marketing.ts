'use client';

import type { MarketingOverview } from '@nexus/contracts';
import { useResource } from './api';
import { useLive } from './live';

/** Un recurso de marketing, que se vuelve a leer cuando algo cambia o termina. */
export function useMarketing<T>(path: string) {
  const resource = useResource<T>(path, 15_000);
  useLive((changed) => {
    if (changed === null || changed === 'marketing' || changed === 'ia') void resource.reload();
  });
  return resource;
}
/** Estado de la cuenta publicitaria, con su moneda y su zona horaria. */
export const useAdAccount = () => useMarketing<MarketingOverview>('/marketing');

/** Fecha y hora en la zona de la cuenta publicitaria, que es la que cuenta para el gasto. */
export const whenIn = (iso: string, timeZone: string) => new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(iso));

/** El día, hace `ago` días, en esa zona y como lo pide el campo de fecha. */
export const dayIn = (timeZone: string, ago = 0) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(Date.now() - ago * 86_400_000));
