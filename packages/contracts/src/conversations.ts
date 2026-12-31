import { z } from 'zod';
import type { Consent } from './crm.js';

// ─── Adjuntos ───────────────────────────────────────────────────────────────

export type MediaKind = 'image' | 'video' | 'audio' | 'sticker' | 'document';
const MB = 1024 * 1024;

/** Lo que WhatsApp admite de cada clase. Lo demás viaja como documento. */
const MEDIA: Array<{ kind: MediaKind; mimes: string[]; maxBytes: number }> = [
  { kind: 'image', mimes: ['image/jpeg', 'image/png'], maxBytes: 5 * MB },
  { kind: 'sticker', mimes: ['image/webp'], maxBytes: 0.5 * MB },
  { kind: 'video', mimes: ['video/mp4', 'video/3gpp'], maxBytes: 16 * MB },
  { kind: 'audio', mimes: ['audio/aac', 'audio/amr', 'audio/mpeg', 'audio/mp4', 'audio/ogg'], maxBytes: 16 * MB },
];
export const MAX_FILE_BYTES = 100 * MB;

export function mediaKind(mime: string): { kind: MediaKind; maxBytes: number } {
  const base = mime.split(';')[0]!.trim().toLowerCase();
  return MEDIA.find((m) => m.mimes.includes(base)) ?? { kind: 'document', maxBytes: MAX_FILE_BYTES };
}

export interface FileInfo {
  id: string;
  mime: string;
  name: string | null;
  size: number | null;
  state: 'pending' | 'ready' | 'error';
}

// ─── Mensajes ───────────────────────────────────────────────────────────────

const replyTo = z.uuid().optional();
const param = z.string().trim().min(1).max(1024);

export const outgoingMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().trim().min(1).max(4096), replyTo }),
  z.object({ type: z.literal('file'), fileId: z.uuid(), caption: z.string().trim().max(1024).optional(), replyTo }),
  z.object({
    type: z.literal('template'),
    name: z.string().min(1).max(512),
    language: z.string().min(2).max(20),
    header: z.array(param).max(10).default([]),
    body: z.array(param).max(50).default([]),
  }),
  z.object({
    type: z.literal('location'),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    name: z.string().trim().max(200).optional(),
    address: z.string().trim().max(300).optional(),
    replyTo,
  }),
  z.object({
    type: z.literal('products'),
    catalogId: z.string().min(1).max(100),
    retailerIds: z.array(z.string().min(1).max(100)).min(1).max(30),
    text: z.string().trim().max(1024).optional(),
  }),
  z.object({ type: z.literal('reaction'), messageId: z.uuid(), emoji: z.string().max(32) }),
]);
export type OutgoingMessage = z.infer<typeof outgoingMessage>;

/**
 * `id` lo genera la pantalla: repetir la petición no repite el mensaje.
 * `seenSeq` es el último mensaje que la persona tenía a la vista.
 */
export const sendMessageInput = z.object({
  id: z.uuid(),
  seenSeq: z.int().min(0),
  force: z.boolean().default(false),
  message: outgoingMessage,
});
export type SendMessage = z.infer<typeof sendMessageInput>;

export type MessageStatus =
  | 'received' | 'queued' | 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'unknown' | 'cancelled';

export interface Message {
  id: string;
  seq: number;
  direction: 'in' | 'out';
  type: string;
  body: string | null;
  payload: unknown;
  status: MessageStatus;
  error: string | null;
  sentAt: string;
  authorName: string | null;
  /** Escrito desde Facebook, fuera de Nexus. */
  isExternal: boolean;
  proposalId: string | null;
  /** Se puede citar o reaccionar solo si el canal ya le dio identificador. */
  addressable: boolean;
  quoted: { body: string | null; type: string; direction: 'in' | 'out' } | null;
  file: FileInfo | null;
  customerReaction: string | null;
  ownReaction: string | null;
}

// ─── Conversaciones y contactos ─────────────────────────────────────────────

export const CHANNELS = { whatsapp: 'WhatsApp', messenger: 'Messenger' } as const;
export type Channel = keyof typeof CHANNELS;
/** Lo que Messenger admite: menos texto, archivos de hasta 25 MB y sin texto al pie. */
export const MESSENGER_MAX_TEXT = 2000;
export const MESSENGER_MAX_BYTES = 25 * MB;

export interface Label {
  id: string;
  name: string;
  color: string;
}
export interface Contact {
  id: string;
  name: string;
  customName: string | null;
  profileName: string | null;
  phone: string | null;
  notes: string | null;
  isBlocked: boolean;
  labels: Label[];
  /** Una por canal; solo las que puede ver quien pregunta. */
  conversations: Array<{ id: string; channel: Channel }>;
  /** La última unión con otra ficha, si se puede deshacer. */
  merge: { id: string; name: string; at: string } | null;
  /** Lo último que consta en cada canal sobre recibir promociones. Sin fila: no consta permiso. */
  consents: Consent[];
}
export interface Conversation {
  id: string;
  channel: Channel;
  contact: Contact;
  assignedTo: { id: string; name: string } | null;
  lastMessageAt: string | null;
  lastMessage: { body: string | null; type: string; direction: 'in' | 'out'; status: MessageStatus } | null;
  unreadCount: number;
  isArchived: boolean;
  isPinned: boolean;
  isMuted: boolean;
  /** Pasada esta hora, WhatsApp solo admite plantillas y Messenger nada. */
  windowClosesAt: string | null;
  /** Messenger: límite para que responda una persona. Null si Meta no concedió el permiso. */
  extendedUntil: string | null;
  pendingDrafts: number;
}

const flag = z.enum(['true', 'false']).transform((v) => v === 'true');
export const conversationQuery = z.object({
  q: z.string().trim().max(100).default(''),
  labelId: z.uuid().optional(),
  unread: flag.default(false),
  archived: flag.default(false),
  mine: flag.default(false),
  channel: z.enum(['whatsapp', 'messenger']).optional(),
});
export const newConversationInput = z.object({
  phone: z
    .string()
    .transform((v) => v.replace(/[\s().-]/g, '').replace(/^(\+|00)/, ''))
    .refine((v) => /^[1-9]\d{6,14}$/.test(v), 'Escribe el número con prefijo de país, p. ej. +34 600 111 222'),
  name: z.string().trim().max(120).optional(),
});
export const updateConversationInput = z
  .object({ isArchived: z.boolean(), isPinned: z.boolean(), isMuted: z.boolean() })
  .partial();
/** `from` es quien figuraba en pantalla: si ya cambió, se avisa en vez de pisarlo. */
export const assignInput = z.object({ from: z.uuid().nullable(), to: z.uuid().nullable() });

export const contactQuery = z.object({ q: z.string().trim().max(100).default(''), labelId: z.uuid().optional() });
export const updateContactInput = z
  .object({ name: z.string().trim().max(120).nullable(), notes: z.string().max(4000).nullable(), isBlocked: z.boolean() })
  .partial();
export const contactLabelsInput = z.object({ labelIds: z.array(z.uuid()).max(50) });
export const mergeInput = z.object({ from: z.uuid() });
export const labelInput = z.object({
  name: z.string().trim().min(1).max(40),
  color: z.string().toLowerCase().regex(/^#[0-9a-f]{6}$/, 'Color inválido'),
});

// ─── Reglas de borradores ───────────────────────────────────────────────────

const minutes = z.int().min(0).max(1439).nullable().default(null);
export const draftRuleInput = z
  .object({
    name: z.string().trim().min(1).max(80),
    kind: z.enum(['welcome', 'away', 'keyword']),
    enabled: z.boolean().default(true),
    keyword: z.string().trim().max(120).nullable().default(null),
    matchType: z.enum(['contains', 'equals', 'starts_with']).default('contains'),
    /** El límite de Messenger: el mismo borrador sirve en los dos canales. */
    replyText: z.string().trim().min(1).max(MESSENGER_MAX_TEXT),
    activeFrom: minutes,
    activeTo: minutes,
    priority: z.int().min(0).max(100).default(0),
  })
  .refine((r) => r.kind !== 'keyword' || r.keyword, 'Escribe la palabra clave')
  .refine((r) => (r.activeFrom === null) === (r.activeTo === null), 'Indica las dos horas o ninguna');
export type DraftRuleInput = z.infer<typeof draftRuleInput>;
export type DraftRule = DraftRuleInput & { id: string };

// ─── Lo que hay en Meta ─────────────────────────────────────────────────────

export interface Template {
  name: string;
  language: string;
  category: string;
  components: Array<{ type: string; format?: string; text?: string; buttons?: unknown[] }>;
}
export interface Product {
  catalogId: string;
  retailerId: string;
  name: string;
  description: string | null;
  price: string | null;
  availability: string | null;
  imageUrl: string | null;
}
export interface WhatsAppLibrary {
  /** Null: el worker aún no ha informado. */
  connection: { connected: boolean; phone: string | null; verifiedName: string | null; quality: string | null; error: string | null } | null;
  templates: Template[];
  products: Product[];
  syncedAt: string | null;
}

const blanks = (text = '') => new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1])).size;
const part = (t: Template, type: string) => t.components.find((c) => c.type === type);

/** Huecos que hay que rellenar, o el motivo por el que aún no se puede usar aquí. */
export function templateFields(t: Template): { header: number; body: number; unsupported: string | null } {
  const header = part(t, 'HEADER');
  const media = header?.format && header.format !== 'TEXT';
  const named = /\{\{[^\d}]/.test(`${header?.text ?? ''}${part(t, 'BODY')?.text ?? ''}`);
  const buttons = JSON.stringify(part(t, 'BUTTONS')?.buttons ?? []).includes('{{');
  return {
    header: media ? 0 : blanks(header?.text),
    body: blanks(part(t, 'BODY')?.text),
    unsupported: media ? 'Lleva un archivo en la cabecera' : named ? 'Usa variables con nombre' : buttons ? 'Lleva botones con variables' : null,
  };
}
export function renderTemplate(t: Template, header: string[], body: string[]): string {
  const fill = (text: string | undefined, values: string[]) => text?.replace(/\{\{(\d+)\}\}/g, (m, n: string) => values[Number(n) - 1] ?? m);
  return [fill(part(t, 'HEADER')?.text, header), fill(part(t, 'BODY')?.text, body), part(t, 'FOOTER')?.text].filter(Boolean).join('\n');
}

export interface ConversationStats {
  unread: number;
  openWindows: number;
  received7d: number;
  sent7d: number;
  failed7d: number;
  billable7d: number;
  failedJobs: number;
  byLabel: Array<Label & { contacts: number }>;
}
