import { z } from 'zod';
import type { AiReason, AiRunState, AiStatus } from './ai.js';

const id = z.uuid();
const name = z.string().trim().min(1, 'Falta el nombre').max(120);
const minor = z.int().min(1, 'Falta el importe').max(1_000_000_000_000);

// ─── Conexión y topes ───────────────────────────────────────────────────────

export interface AdsConnection {
  connected: boolean;
  /** La cuenta puede publicar anuncios. */
  active?: boolean;
  name?: string | null;
  currency?: string | null;
  timeZone?: string | null;
  pageName?: string | null;
  error: string | null;
}
export const capsInput = z
  .object({ dailyMinor: minor, monthlyMinor: minor, campaignMinor: minor })
  .refine((v) => v.dailyMinor <= v.monthlyMinor, 'El tope diario no puede pasar del mensual');
export type CapsInput = z.infer<typeof capsInput>;
export type Caps = { [K in keyof CapsInput]: number | null } & { currency: string | null };
export interface MarketingOverview {
  connection: AdsConnection | null;
  syncedAt: string | null;
  caps: Caps;
  /** Gasto posible este mes y ritmo de hoy, contando todo lo que ya está aprobado. */
  month: { committedMinor: number; spentMinor: number };
  today: { paceMinor: number };
  /** Campañas de la cuenta que no se crearon aquí: se miden, pero no se gobiernan. */
  outside: Array<{ id: string; name: string; status: string }>;
}

// ─── Estrategia ─────────────────────────────────────────────────────────────

export const STRATEGY_FIELDS = {
  goal: 'Objetivo', audience: 'Público', message: 'Mensaje', offer: 'Oferta', budget: 'Presupuesto', metric: 'Cómo sabremos si funciona',
} as const;
const long = z.string().trim().max(2000);
export const strategyInput = z.object({
  name,
  body: z.object({ goal: long.min(1, 'Falta el objetivo'), audience: long, message: long, offer: long, budget: long, metric: long }),
  /** La investigación de la que sale, si la hizo la IA. */
  runId: id.optional(),
});
export type StrategyInput = z.infer<typeof strategyInput>;
export interface Strategy extends Omit<StrategyInput, 'runId'> {
  id: string;
  version: number;
  sources: MarketingSource[];
  updatedAt: string;
  updatedByName: string;
}

// ─── Públicos ───────────────────────────────────────────────────────────────

export const GENDERS = { todos: 'Todas las personas', hombres: 'Hombres', mujeres: 'Mujeres' } as const;
const place = { key: z.string().regex(/^\d{1,20}$/), name: z.string().trim().min(1).max(120) };
export const targetingInput = z
  .object({
    regions: z.array(z.object(place)).max(50),
    cities: z.array(z.object({ ...place, radiusKm: z.int().min(17, 'El radio va de 17 a 80 km').max(80, 'El radio va de 17 a 80 km') })).max(50),
    ageMin: z.int().min(18, 'La edad va de 18 a 65').max(65, 'La edad va de 18 a 65'),
    ageMax: z.int().min(18, 'La edad va de 18 a 65').max(65, 'La edad va de 18 a 65'),
    gender: z.enum(['todos', 'hombres', 'mujeres']),
    interests: z.array(z.object({ id: place.key, name: place.name })).max(25),
  })
  .refine((t) => t.ageMin <= t.ageMax, 'La edad mínima es mayor que la máxima');
export type Targeting = z.infer<typeof targetingInput>;
export const audienceInput = z.object({ name, targeting: targetingInput, isActive: z.boolean().default(true) });
export type AudienceInput = z.infer<typeof audienceInput>;
export interface Audience extends AudienceInput {
  id: string;
  reach: { from: number; to: number; at: string } | { error: string; at: string } | null;
}
/** Con la categoría de productos financieros, Meta no deja elegir a quién por edad, sexo ni intereses. */
export function financialObstacle(t: Targeting): string | null {
  if (t.ageMin !== 18 || t.ageMax !== 65 || t.gender !== 'todos') return 'Un anuncio de productos financieros va a todas las edades (18 a 65+) y a todas las personas';
  if (t.interests.length) return 'Un anuncio de productos financieros no puede elegir intereses';
  if (t.cities.some((c) => c.radiusKm < 25)) return 'Un anuncio de productos financieros necesita un radio de al menos 25 km';
  return null;
}
export const targetingText = (t: Targeting): string =>
  [
    [...t.regions.map((r) => r.name), ...t.cities.map((c) => `${c.name} y ${c.radiusKm} km alrededor`)].join(', ') || 'Todo el país',
    `de ${t.ageMin} a ${t.ageMax === 65 ? '65 o más' : t.ageMax} años`,
    GENDERS[t.gender].toLowerCase(),
    t.interests.length ? `con interés en ${t.interests.map((i) => i.name).join(', ')}` : '',
  ].filter(Boolean).join(' · ');

export const LOOKUPS = { region: 'Departamento', ciudad: 'Ciudad', interes: 'Interés' } as const;
export const lookupInput = z.object({ kind: z.enum(['region', 'ciudad', 'interes']), query: z.string().trim().min(2, 'Escribe al menos dos letras').max(80) });
export type LookupInput = z.infer<typeof lookupInput>;
export interface LookupItem {
  key: string;
  name: string;
}

// ─── Creatividades ──────────────────────────────────────────────────────────

export const creativeInput = z.object({
  name,
  headline: z.string().trim().min(1, 'Falta el título').max(40),
  body: z.string().trim().min(1, 'Falta el texto').max(500),
  description: z.string().trim().max(60).transform((v) => v || null).nullable(),
  fileId: id,
  isActive: z.boolean().default(true),
});
export type CreativeInput = z.infer<typeof creativeInput>;
export interface Creative extends CreativeInput {
  id: string;
}

// ─── Campañas ───────────────────────────────────────────────────────────────

/** Todas dentro de Facebook: no hay otra que elegir, y la base de datos rechaza cualquier otra. */
export const PLACEMENTS = {
  feed: 'Noticias de Facebook', facebook_reels: 'Reels de Facebook', story: 'Historias de Facebook',
  marketplace: 'Marketplace', search: 'Resultados de búsqueda de Facebook', profile_feed: 'Perfiles de Facebook',
} as const;
export type Placement = keyof typeof PLACEMENTS;
export const DESTINATIONS = { whatsapp: 'Abrir una conversación de WhatsApp', messenger: 'Abrir una conversación de Messenger' } as const;
export const DESTINATION_BUTTONS = { whatsapp: 'Enviar WhatsApp', messenger: 'Enviar mensaje' } as const;
export const MAX_CAMPAIGN_DAYS = 90;

export const campaignInput = z
  .object({
    name,
    strategyId: id.nullable(),
    audienceId: id,
    creativeIds: z.array(id).min(1, 'Elige al menos un anuncio').max(5, 'Hasta cinco anuncios por campaña'),
    destination: z.enum(['whatsapp', 'messenger']),
    isFinancial: z.boolean(),
    placements: z.array(z.enum(Object.keys(PLACEMENTS) as [Placement, ...Placement[]], 'Solo se admiten ubicaciones de Facebook')).min(1),
    budgetMinor: minor,
    startsAt: z.iso.datetime({ offset: true }),
    endsAt: z.iso.datetime({ offset: true }),
  })
  .refine((v) => v.placements.includes('feed'), 'Las demás ubicaciones necesitan también la de Noticias')
  .refine((v) => new Set(v.creativeIds).size === v.creativeIds.length, 'Hay un anuncio repetido')
  .refine((v) => Date.parse(v.endsAt) - Date.parse(v.startsAt) >= 86_400_000, 'La campaña tiene que durar al menos 24 horas')
  .refine((v) => Date.parse(v.endsAt) - Date.parse(v.startsAt) <= MAX_CAMPAIGN_DAYS * 86_400_000, `Una campaña dura como mucho ${MAX_CAMPAIGN_DAYS} días`);
export type CampaignInput = z.infer<typeof campaignInput>;

export const campaignActionInput = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['crear', 'activar', 'pausar']) }),
  z.object({ action: z.literal('presupuesto'), budgetMinor: minor, endsAt: z.iso.datetime({ offset: true }) }),
]);
export type CampaignAction = z.infer<typeof campaignActionInput>;

export type CampaignState = 'draft' | 'proposed' | 'paused' | 'active' | 'gone';
export const CAMPAIGN_STATES: Record<CampaignState, string> = {
  draft: 'Borrador', proposed: 'Pendiente de aprobar', paused: 'En pausa', active: 'Activa', gone: 'Ya no está en Meta',
};
/** Estado de cada anuncio según Meta. */
export const AD_REVIEWS: Record<string, string> = {
  ACTIVE: 'Publicándose', PAUSED: 'En pausa', CAMPAIGN_PAUSED: 'Listo, con la campaña en pausa', ADSET_PAUSED: 'En pausa', PENDING_REVIEW: 'En revisión por Meta',
  IN_PROCESS: 'Meta lo está procesando', DISAPPROVED: 'Rechazado por Meta', PREAPPROVED: 'Aceptado por Meta', PENDING_BILLING_INFO: 'Falta el método de pago en Meta',
  WITH_ISSUES: 'Con problemas: míralo en Meta', DELETED: 'Borrado en Meta', ARCHIVED: 'Archivado en Meta',
};
export interface AdPiece {
  adId: string;
  name: string;
  headline: string;
  body: string;
  description: string | null;
  fileId: string;
  /** Cómo lo pinta Meta. Solo existe cuando ya está creado. */
  previewUrl?: string | null;
}
/** Lo que se aprueba: nada de esto puede cambiar después. */
export interface AdPayload {
  campaignId: string;
  name: string;
  destination: keyof typeof DESTINATIONS;
  isFinancial: boolean;
  country: string;
  timeZone: string;
  pageName: string | null;
  audience: { name: string; targeting: Targeting };
  placements: Placement[];
  budgetMinor: number;
  startsAt: string;
  endsAt: string;
  ads: AdPiece[];
  /** Identificadores en Meta, cuando ya existe. */
  target?: string;
  adset?: string;
  before?: { budgetMinor: number; endsAt: string };
}
export const DRIFT_FIELDS = {
  status: 'Estado', budget: 'Presupuesto', start: 'Inicio', end: 'Fin', placements: 'Ubicaciones', audience: 'Público', ads: 'Anuncios', name: 'Nombre', gone: 'Campaña',
} as const;
export interface Drift {
  field: keyof typeof DRIFT_FIELDS;
  expected: string;
  found: string;
}
export interface Campaign extends Omit<CampaignInput, 'creativeIds'> {
  id: string;
  currency: string;
  strategyName: string | null;
  audienceName: string;
  state: CampaignState;
  externalId: string | null;
  /** Ya se puede activar o cambiar: Meta ha devuelto todas sus piezas. */
  isLinked: boolean;
  drift: Drift[];
  observedAt: string | null;
  lastError: string | null;
  ads: Array<Omit<AdPiece, 'adId'> & { adId: string; creativeId: string; review: string | null }>;
  /** Propuestas sin cerrar sobre esta campaña. */
  open: string[];
}

// ─── Resultados ─────────────────────────────────────────────────────────────

const day = z.iso.date();
export const resultsQuery = z
  .object({ from: day, to: day })
  .refine((v) => v.from <= v.to, 'La primera fecha es posterior a la última')
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 366 * 86_400_000, 'Como mucho, un año');
export interface ResultRow {
  adId: string;
  adName: string;
  campaignId: string | null;
  campaignName: string;
  spendMinor: number;
  impressions: number;
  clicks: number;
  /** Conversaciones según Meta, y personas que de verdad llegaron aquí por ese anuncio. */
  metaConversations: number;
  arrivals: number;
  sales: number;
  revenueMinor: number;
}
export interface Results {
  from: string;
  to: string;
  timeZone: string;
  /** Moneda de la cuenta publicitaria, y la de las ventas. */
  currency: string | null;
  salesCurrency: string | null;
  rows: ResultRow[];
  totals: { spendMinor: number; accountMinor: number | null; arrivals: number; sales: number; revenueMinor: number };
  /** Ventas del periodo, con su anuncio o sin él. */
  sales: Array<{ id: string; contactName: string; soldAt: string; totalMinor: number; currency: string; ad: { id: string; name: string; campaignName: string | null; at: string } | null }>;
  unattributed: { sales: number; revenueMinor: number };
  syncedAt: string | null;
}
export const ATTRIBUTION_DAYS = 90;

export interface Recommendation {
  id: string;
  campaignId: string | null;
  campaignName: string | null;
  action: 'pausar' | 'presupuesto' | 'revisar';
  budgetMinor: number | null;
  currency: string | null;
  title: string;
  data: string[];
  reason: string;
  effect: string;
  origin: 'ai' | 'rule';
  state: 'open' | 'prepared' | 'dismissed';
  createdAt: string;
}

// ─── Inteligencia artificial ────────────────────────────────────────────────

export const MARKETING_TASKS = ['investigar', 'redactar', 'recomendar'] as const;
export type MarketingTask = (typeof MARKETING_TASKS)[number];
export const marketingAiInput = z.discriminatedUnion('task', [
  z.object({ task: z.literal('investigar'), goal: z.string().trim().min(5, 'Explica qué quieres conseguir').max(1000), web: z.boolean() }),
  z.object({ task: z.literal('redactar'), strategyId: id }),
  z.object({ task: z.literal('recomendar') }),
]);
export type MarketingAiInput = z.infer<typeof marketingAiInput>;
export type MarketingSource =
  | { kind: 'datos'; title: string; text: string }
  | { kind: 'conocimiento'; title: string; text: string }
  | { kind: 'web'; title: string; url: string };
export interface Research {
  findings: Array<{ text: string; source: string }>;
  strategy: StrategyInput['body'] & { name: string };
  missing: string[];
  warnings: string[];
}
export interface AdTexts {
  options: Array<{ headline: string; body: string; description: string; blocked: string[]; warnings: string[] }>;
}
export interface MarketingAiRun {
  id: string;
  task: MarketingTask;
  state: AiRunState;
  reason: AiReason | null;
  input: MarketingAiInput;
  result: Research | AdTexts | { count: number } | null;
  sources: MarketingSource[];
  at: string;
}
export interface MarketingAi extends AiStatus {
  /** La última de cada tarea. */
  runs: MarketingAiRun[];
}

// ─── Envíos a varios ────────────────────────────────────────────────────────

export const MAX_RECIPIENTS = 2000;
export const sendPreviewInput = z.object({ labelIds: z.array(id).max(50) });
export const NAME_TOKEN = '{nombre}';
export const massSendInput = sendPreviewInput.extend({
  name,
  template: z.object({ name: z.string().min(1).max(512), language: z.string().min(2).max(15) }),
  header: z.array(z.string().trim().min(1).max(60)).max(1),
  body: z.array(z.string().trim().min(1).max(1024)).max(20),
  /** Lo que cobra Meta por mensaje entregado, según la tarifa del negocio. */
  unitCostMinor: z.int().min(1, 'Escribe lo que cobra Meta por mensaje').max(1_000_000),
  officeHours: z.boolean(),
  /** Cuántas personas vio al prepararlo. */
  expected: z.int().min(1, 'No hay nadie a quien enviar').max(MAX_RECIPIENTS),
});
export type MassSendInput = z.infer<typeof massSendInput>;
export const EXCLUSIONS = {
  no_consent: 'Sin permiso para promociones', opted_out: 'Se dieron de baja', blocked: 'Bloqueadas', no_address: 'Sin WhatsApp',
} as const;
export interface SendPreview {
  count: number;
  sample: string[];
  excluded: Record<keyof typeof EXCLUSIONS, number>;
}
export type SendState = 'draft' | 'proposed' | 'sending' | 'paused' | 'done' | 'cancelled';
export const SEND_STATES: Record<SendState, string> = {
  draft: 'Borrador', proposed: 'Pendiente de aprobar', sending: 'Enviando', paused: 'En pausa', done: 'Terminado', cancelled: 'No se envió',
};
export interface MassSend {
  id: string;
  name: string;
  preview: string;
  state: SendState;
  pausedReason: string | null;
  officeHours: boolean;
  createdAt: string;
  counts: { total: number; pending: number; queued: number; sent: number; delivered: number; read: number; failed: number; unknown: number; skipped: number };
  problems: Array<{ reason: string; count: number }>;
}
