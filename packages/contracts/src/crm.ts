import { z } from 'zod';
import type { Channel } from './conversations.js';

/** De dónde vino. «Desconocido» se muestra tal cual: no se inventa un origen. */
export const SOURCES = {
  desconocido: 'Sin determinar',
  directo: 'Escribió por su cuenta',
  anuncio: 'Anuncio',
  publicacion: 'Publicación',
  recomendacion: 'Recomendación',
  otro: 'Otro',
} as const;
export type Source = keyof typeof SOURCES;
const source = z.enum(Object.keys(SOURCES) as [Source, ...Source[]]);

// ─── Dinero ─────────────────────────────────────────────────────────────────

/**
 * Decimales de la moneda. El dinero se guarda siempre en su unidad mínima, la misma que usa Meta en publicidad.
 * La lista es fija porque cada navegador da un número distinto para el peso colombiano.
 */
const WITHOUT_CENTS = ['CLP', 'COP', 'CRC', 'HUF', 'IDR', 'ISK', 'JPY', 'KRW', 'PYG', 'TWD', 'VND'];
export const digitsOf = (currency: string): number => (WITHOUT_CENTS.includes(currency) ? 0 : 2);
export function moneyText(minor: number, currency: string): string {
  const digits = digitsOf(currency);
  const whole = minor % 10 ** digits === 0;
  return new Intl.NumberFormat('es', {
    style: 'currency', currency, useGrouping: 'always', minimumFractionDigits: whole ? 0 : digits, maximumFractionDigits: digits,
  }).format(minor / 10 ** digits);
}
/**
 * Lee un importe escrito a mano: «1.500.000», «1500000», «1.500,50» o «1500.5».
 * Null si no se entiende o tiene más decimales que la moneda.
 */
export function parseMoney(text: string, currency: string): number | null {
  let v = text.replace(/[\s$€]/g, '');
  const groups = /^\d{1,3}(\.\d{3})+(,\d+)?$/.test(v) ? '.' : /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(v) ? ',' : null;
  if (groups) v = v.replaceAll(groups, '');
  const m = /^(\d+)(?:[.,](\d+))?$/.exec(v);
  const digits = digitsOf(currency);
  if (!m || (m[2]?.length ?? 0) > digits) return null;
  const minor = Number(m[1]! + (m[2] ?? '').padEnd(digits, '0'));
  return minor <= MAX_MINOR ? minor : null;
}
const MAX_MINOR = 1_000_000_000_000_000;
const minor = z.int().min(0).max(MAX_MINOR);

// ─── Embudo ─────────────────────────────────────────────────────────────────

export interface Stage {
  id: string;
  name: string;
}
/** El embudo entero, en orden. Lo que falte se retira; lo que no trae `id` se crea. */
export const pipelineInput = z.object({
  stages: z
    .array(z.object({ id: z.uuid().optional(), name: z.string().trim().min(1, 'Pon nombre a cada etapa').max(40) }))
    .min(1, 'El embudo necesita al menos una etapa')
    .max(12)
    .refine((s) => new Set(s.map((x) => x.name.toLowerCase())).size === s.length, 'Hay dos etapas con el mismo nombre'),
});

const title = z.string().trim().min(1).max(160);
const id = z.uuid();
export const createOpportunityInput = z
  .object({ conversationId: id.optional(), contactId: id.optional(), title: title.optional() })
  .refine((v) => Boolean(v.conversationId) !== Boolean(v.contactId), 'Indica una conversación o un contacto');
export const updateOpportunityInput = z
  .object({
    title,
    stageId: id,
    valueMinor: minor.nullable(),
    source,
    ownerId: id.nullable(),
    notes: z.string().trim().max(4000).nullable(),
  })
  .partial();
export const loseInput = z.object({ reason: z.string().trim().min(1, 'Indica por qué se pierde').max(500) });
export const opportunityQuery = z.object({
  state: z.enum(['open', 'won', 'lost']).optional(),
  contactId: id.optional(),
  mine: z.enum(['true', 'false']).transform((v) => v === 'true').default(false),
});

/** Sin fechas, las últimas. Con ellas, todas las de esos días. */
export const salesQuery = z
  .object({ from: z.iso.date(), to: z.iso.date() })
  .partial()
  .refine((v) => !v.from === !v.to, 'Faltan las dos fechas');

export interface Person {
  id: string;
  name: string;
}
export interface Opportunity {
  id: string;
  title: string;
  contact: Person;
  conversationId: string | null;
  channel: Channel | null;
  stage: Stage;
  state: 'open' | 'won' | 'lost';
  valueMinor: number | null;
  currency: string | null;
  source: Source;
  owner: Person | null;
  notes: string | null;
  lostReason: string | null;
  createdAt: string;
  /** Desde cuándo está en la etapa actual. */
  since: string;
  openTasks: number;
}
export interface OpportunityDetail extends Opportunity {
  history: Array<{ stage: string; state: Opportunity['state']; byName: string; at: string }>;
}

// ─── Tareas ─────────────────────────────────────────────────────────────────

export const createTaskInput = z.object({
  title: z.string().trim().min(1).max(200),
  dueAt: z.iso.datetime({ offset: true }),
  assignedTo: id.optional(),
  opportunityId: id.optional(),
  contactId: id.optional(),
});
export const updateTaskInput = z
  .object({ title: z.string().trim().min(1).max(200), dueAt: z.iso.datetime({ offset: true }), assignedTo: id, done: z.boolean() })
  .partial();
export const taskQuery = z.object({
  /** `alerts`: las vencidas de las que tiene que ocuparse quien pregunta. */
  show: z.enum(['open', 'done', 'alerts']).default('open'),
  everyone: z.enum(['true', 'false']).transform((v) => v === 'true').default(false),
  opportunityId: id.optional(),
});
export interface Task {
  id: string;
  title: string;
  dueAt: string;
  overdue: boolean;
  doneAt: string | null;
  assignedTo: Person;
  contact: Person | null;
  opportunity: { id: string; title: string } | null;
}

// ─── Productos y ventas ─────────────────────────────────────────────────────

export const productInput = z.object({
  name: z.string().trim().min(1).max(160),
  sku: z.string().trim().max(60).transform((v) => v || null).nullable().default(null),
  priceMinor: minor,
  isActive: z.boolean().default(true),
});
/** El catálogo propio. No es el de WhatsApp, que se lleva en Meta. */
export interface OwnProduct {
  id: string;
  name: string;
  sku: string | null;
  priceMinor: number;
  currency: string;
  isActive: boolean;
}

export const saleInput = z
  .object({
    id,
    opportunityId: id.optional(),
    contactId: id.optional(),
    source: source.optional(),
    sellerId: id.optional(),
    soldAt: z.iso.datetime({ offset: true }).optional(),
    /** La moneda que la persona tenía a la vista. */
    currency: z.string().regex(/^[A-Z]{3}$/),
    items: z
      .array(
        z.object({
          productId: id.optional(),
          name: z.string().trim().min(1).max(160),
          quantity: z.int().min(1).max(100_000),
          unitPriceMinor: minor,
        }),
      )
      .min(1, 'Añade al menos un producto')
      .max(100),
  })
  .refine((v) => Boolean(v.opportunityId) !== Boolean(v.contactId), 'Indica una oportunidad o un contacto')
  .refine((v) => v.items.reduce((sum, i) => sum + i.quantity * i.unitPriceMinor, 0) <= MAX_MINOR, 'El importe es demasiado alto');
export type SaleInput = z.infer<typeof saleInput>;
export const cancelSaleInput = z.object({ reason: z.string().trim().min(1, 'Indica por qué se anula').max(500) });

export interface Sale {
  id: string;
  contact: Person;
  opportunityId: string | null;
  channel: Channel | null;
  source: Source;
  totalMinor: number;
  currency: string;
  seller: Person;
  soldAt: string;
  items: Array<{ name: string; quantity: number; unitPriceMinor: number }>;
  cancelled: { at: string; byName: string; reason: string } | null;
}

// ─── Permisos, bajas e importación ──────────────────────────────────────────

export const consentInput = z
  .object({ channel: z.enum(['whatsapp', 'messenger']), granted: z.boolean(), evidence: z.string().trim().max(500).optional() })
  .refine((v) => !v.granted || v.evidence, 'Indica cómo dio su permiso');
export interface Consent {
  channel: Channel;
  granted: boolean;
  source: 'equipo' | 'mensaje' | 'whatsapp';
  evidence: string | null;
  at: string;
}

/** Un mensaje que solo dice esto es una baja. Dentro de una frase no se interpreta. */
const OPT_OUT = ['baja', 'stop', 'darme de baja', 'dar de baja', 'quiero darme de baja', 'no mas mensajes', 'no mas publicidad', 'cancelar suscripcion', 'unsubscribe'];
export function isOptOut(text: string | null): boolean {
  const plain = (text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim();
  return OPT_OUT.includes(plain);
}

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 10_000;
export const importQuery = z.object({
  prefix: z.string().regex(/^[1-9]\d{0,2}$/, 'El prefijo de país son 1 a 3 cifras, p. ej. 57'),
  /** Sin esto solo dice qué pasaría. */
  apply: z.enum(['true', 'false']).transform((v) => v === 'true').default(false),
});
export interface ImportResult {
  applied: boolean;
  rows: number;
  created: number;
  existing: number;
  repeated: number;
  invalid: Array<{ line: number; reason: string }>;
  invalidCount: number;
}
