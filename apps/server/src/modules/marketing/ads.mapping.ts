import { digitsOf, moneyText, PLACEMENTS, type AdPayload, type Drift, type Placement, type Targeting } from '@nexus/contracts';

/** Lo que leemos de una campaña en Meta. Todo es opcional: lo escribe un tercero. */
export interface RemoteTargeting {
  age_min?: number;
  age_max?: number;
  genders?: number[];
  geo_locations?: { countries?: string[]; regions?: Array<{ key?: string | number }>; cities?: Array<{ key?: string | number; radius?: number }> };
  flexible_spec?: Array<{ interests?: Array<{ id?: string | number }> } & Record<string, unknown>>;
  publisher_platforms?: string[];
  facebook_positions?: string[];
  targeting_automation?: { advantage_audience?: number };
  [other: string]: unknown;
}
export interface RemoteCampaign {
  id: string;
  name?: string;
  status?: string;
  daily_budget?: string;
  lifetime_budget?: string;
  adsets?: { data?: Array<{ id: string; status?: string; lifetime_budget?: string; start_time?: string; end_time?: string; targeting?: RemoteTargeting }> };
  ads?: { data?: RemoteAd[] };
}
export interface RemoteAd {
  id: string;
  name?: string;
  status?: string;
  effective_status?: string;
  creative?: { id?: string };
}
export const CAMPAIGN_FIELDS =
  'id,name,status,daily_budget,lifetime_budget,adsets.limit(10){id,status,lifetime_budget,start_time,end_time,targeting},ads.limit(50){id,name,status,effective_status,creative{id}}';

/** Cómo debe estar una campaña, o cómo está. Los textos se comparan y son los que se enseñan. */
export interface Snapshot {
  name: string;
  status: string;
  budget: number | null;
  start: string | null;
  end: string | null;
  placements: string;
  audience: string;
  /** Null hasta que se leen de Meta por primera vez. */
  ads: string | null;
}

const short = (id: string) => id.slice(0, 8);
/** La marca permite reconocer en Meta lo que creamos, aunque se perdiera su respuesta. */
export const remoteName = (name: string, id: string) => `${name} · ${short(id)}`;
export const isNamed = (remote: string | undefined, id: string) => Boolean(remote?.endsWith(` · ${short(id)}`));

/**
 * Las ubicaciones van siempre escritas: si faltan, Meta elige todas sus
 * plataformas. Y se apaga que Meta amplíe el público por su cuenta.
 */
export function targetingFor(t: Targeting, country: string, placements: Placement[]): RemoteTargeting {
  const somewhere = t.regions.length + t.cities.length > 0;
  return {
    age_min: t.ageMin,
    age_max: t.ageMax,
    ...(t.gender === 'todos' ? {} : { genders: [t.gender === 'hombres' ? 1 : 2] }),
    geo_locations: somewhere
      ? {
          ...(t.regions.length ? { regions: t.regions.map(({ key }) => ({ key })) } : {}),
          ...(t.cities.length ? { cities: t.cities.map((c) => ({ key: c.key, radius: c.radiusKm, distance_unit: 'kilometer' })) } : {}),
        }
      : { countries: [country] },
    ...(t.interests.length ? { flexible_spec: [{ interests: t.interests.map(({ id, name }) => ({ id, name })) }] } : {}),
    publisher_platforms: ['facebook'],
    facebook_positions: placements,
    targeting_automation: { advantage_audience: 0 },
  };
}

const sorted = (items: Array<string | number | undefined>) => items.map(String).sort().join(', ');
/** Lo que cambiaría a quién llega y no usamos. Que aparezca es un cambio hecho en Meta. */
const FOREIGN = ['custom_audiences', 'excluded_custom_audiences', 'exclusions', 'excluded_geo_locations', 'behaviors', 'interests', 'locales'];

export function audienceText(t: RemoteTargeting): string {
  const geo = t.geo_locations ?? {};
  const interests = (t.flexible_spec ?? []).flatMap((f) => f.interests ?? []).map((i) => i.id);
  const detailed = (t.flexible_spec ?? []).flatMap((f) => Object.keys(f)).filter((k) => k !== 'interests');
  const extra = [...FOREIGN.filter((k) => t[k] !== undefined && JSON.stringify(t[k]) !== '[]'), ...detailed, ...(t.targeting_automation?.advantage_audience ? ['advantage_audience'] : [])];
  return [
    geo.countries?.length ? `país ${sorted(geo.countries)}` : '',
    geo.regions?.length ? `regiones ${sorted(geo.regions.map((r) => r.key))}` : '',
    geo.cities?.length ? `ciudades ${sorted(geo.cities.map((c) => `${c.key} (${c.radius ?? '?'} km)`))}` : '',
    `${t.age_min ?? 18} a ${t.age_max ?? 65} años`,
    t.genders?.length === 1 ? (t.genders[0] === 1 ? 'hombres' : 'mujeres') : 'todas las personas',
    interests.length ? `intereses ${sorted(interests)}` : '',
    extra.length ? `añadido en Meta: ${sorted(extra)}` : '',
  ].filter(Boolean).join(' · ');
}

export function placementsText(t: RemoteTargeting): string {
  if (!t.publisher_platforms?.length) return 'Todas las plataformas de Meta';
  const others = t.publisher_platforms.filter((p) => p !== 'facebook');
  const own = t.publisher_platforms.includes('facebook')
    ? t.facebook_positions?.length ? t.facebook_positions.map((p) => PLACEMENTS[p as Placement] ?? p) : ['Todas las de Facebook']
    : [];
  return sorted([...own, ...others]);
}

const iso = (value: string | undefined) => (value && Number.isFinite(Date.parse(value)) ? new Date(Math.floor(Date.parse(value) / 1000) * 1000).toISOString() : null);
const STATES: Record<string, string> = { ACTIVE: 'activa', PAUSED: 'en pausa', DELETED: 'borrada', ARCHIVED: 'archivada' };
const state = (s: string | undefined) => STATES[s ?? ''] ?? s ?? 'sin estado';

export function expectedOf(p: AdPayload): Snapshot {
  const targeting = targetingFor(p.audience.targeting, p.country, p.placements);
  return {
    name: remoteName(p.name, p.campaignId), status: 'PAUSED', budget: p.budgetMinor, start: null, end: iso(p.endsAt),
    placements: placementsText(targeting), audience: audienceText(targeting), ads: null,
  };
}

export function observedOf(c: RemoteCampaign): Snapshot {
  const sets = c.adsets?.data ?? [];
  const set = sets[0];
  const ads = (c.ads?.data ?? []).map((a) => `${a.name ?? a.id}: ${state(a.status)}, pieza ${a.creative?.id ?? '?'}`).sort();
  return {
    name: c.name ?? '',
    status: c.status ?? 'UNKNOWN',
    // Cualquier otra forma de presupuesto no es la nuestra: se enseña como diferencia.
    budget: sets.length === 1 && !c.daily_budget && !c.lifetime_budget && set?.lifetime_budget ? Number(set.lifetime_budget) : null,
    start: iso(set?.start_time),
    end: iso(set?.end_time),
    placements: [...new Set(sets.map((s) => placementsText(s.targeting ?? {})))].join(' / ') || 'Sin conjunto de anuncios',
    audience: [...new Set(sets.map((s) => audienceText(s.targeting ?? {})))].join(' / ') || 'Sin conjunto de anuncios',
    ads: [...sets.map((s) => `conjunto ${state(s.status)}`), ...ads].join('; ') || 'ninguno',
  };
}

export function driftOf(expected: Snapshot, found: Snapshot, currency: string, timeZone: string): Drift[] {
  const day = (v: string | null) => (v ? new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(v)) : 'sin fecha');
  const money = (v: number | null) => (v === null ? 'otro tipo de presupuesto' : moneyText(v, currency));
  const texts = (s: Snapshot): Record<keyof Snapshot, string> => ({
    ...s, status: state(s.status), budget: money(s.budget), start: day(s.start), end: day(s.end), ads: s.ads ?? '',
  });
  const [a, b] = [texts(expected), texts(found)];
  return (['status', 'budget', 'start', 'end', 'placements', 'audience', 'ads', 'name'] as const)
    // Lo que aún no se leyó por primera vez no tiene con qué compararse.
    .filter((k) => expected[k] !== null && (expected[k] !== found[k]))
    .map((field) => ({ field, expected: a[field], found: b[field] }));
}

/** «12345.67» en la unidad mínima de la moneda. */
export const minorOf = (spend: string | undefined, currency: string) => Math.round(Number(spend ?? 0) * 10 ** digitsOf(currency)) || 0;
