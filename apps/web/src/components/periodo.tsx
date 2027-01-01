'use client';

import type { BusinessProfile } from '@nexus/contracts';
import { useRouter, useSearchParams } from 'next/navigation';
import { useResource } from '@/lib/api';
import { dayIn } from '@/lib/marketing';

const PERIODS = [7, 30, 90];

/** El periodo elegido, que vive en la dirección: así un enlace o «atrás» lo conservan. */
export function usePeriod() {
  const asked = Number(useSearchParams().get('dias'));
  const days = PERIODS.includes(asked) ? asked : 30;
  const business = useResource<BusinessProfile>('/settings/business');
  const zone = business.data && (business.data.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  return { days, error: business.error, range: zone ? { from: dayIn(zone, days - 1), to: dayIn(zone) } : null };
}

export function PeriodPicker({ days }: { days: number }) {
  const router = useRouter();
  return (
    <div role="group" aria-label="Periodo" className="flex gap-1">
      {PERIODS.map((n) => (
        <button
          key={n}
          type="button"
          aria-pressed={n === days}
          onClick={() => router.replace(`?dias=${n}`, { scroll: false })}
          className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium hover:bg-slate-100 aria-pressed:border-marca aria-pressed:bg-marca aria-pressed:text-white"
        >
          {n} días
        </button>
      ))}
    </div>
  );
}
