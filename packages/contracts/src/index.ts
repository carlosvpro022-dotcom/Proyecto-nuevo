import { z } from 'zod';
import type { AiBasis } from './ai.js';

export * from './conversations.js';
export * from './page.js';
export * from './crm.js';
export * from './ai.js';
export * from './marketing.js';
export * from './dashboard.js';

// ─── Personas ───────────────────────────────────────────────────────────────

export const ROLES = ['propietario', 'marketing', 'asesor'] as const;
export type Role = (typeof ROLES)[number];

/** Roles que no pueden trabajar sin doble factor. */
export const MFA_ROLES: readonly Role[] = ['propietario', 'marketing'];

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  status: 'invited' | 'active' | 'disabled';
  mfaEnrolled: boolean;
}

/** `session`: qué falta para poder trabajar. */
export interface Me {
  user: User;
  session: 'complete' | 'mfa_enroll' | 'mfa_verify';
}

const email = z.string().trim().toLowerCase().pipe(z.email());
const password = z.string().min(12, 'La contraseña necesita al menos 12 caracteres').max(72);
const code = z.string().trim().regex(/^\d{6}$/, 'El código tiene 6 cifras');

export const loginInput = z.object({ email, password: z.string().min(1).max(200) });
export const acceptInvitationInput = z.object({
  token: z.string().min(10).max(200),
  type: z.enum(['invite', 'recovery']),
  password,
});
export const mfaVerifyInput = z.object({ code, factorId: z.uuid().optional() });
export const createUserInput = z.object({
  email,
  name: z.string().trim().min(1).max(120),
  role: z.enum(ROLES),
});
export const updateUserInput = z
  .object({ role: z.enum(ROLES), disabled: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'No hay cambios');

// ─── Aprobación ─────────────────────────────────────────────────────────────

export const PROPOSAL_STATES = [
  'draft', 'pending', 'approved', 'executing', 'executed', 'failed', 'unknown', 'rejected', 'expired', 'cancelled',
] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

/** Operaciones que salen del sistema y quién puede aprobarlas. Cada canal añade las suyas en su fase. */
export const PROPOSAL_KINDS = {
  'whatsapp.mensaje': { label: 'Mensaje de WhatsApp', approvers: ['propietario', 'marketing', 'asesor'], spends: false },
  'whatsapp.lectura': { label: 'Confirmación de lectura', approvers: ['propietario', 'marketing', 'asesor'], spends: false },
  'messenger.mensaje': { label: 'Mensaje de Messenger', approvers: ['propietario', 'marketing', 'asesor'], spends: false },
  'messenger.lectura': { label: 'Confirmación de lectura', approvers: ['propietario', 'marketing', 'asesor'], spends: false },
  'pagina.publicar': { label: 'Publicación en Facebook', approvers: ['propietario', 'marketing'], spends: false },
  'pagina.editar': { label: 'Cambio en una publicación de Facebook', approvers: ['propietario', 'marketing'], spends: false },
  'pagina.borrar': { label: 'Borrar una publicación de Facebook', approvers: ['propietario', 'marketing'], spends: false },
  'pagina.responder': { label: 'Respuesta a un comentario de Facebook', approvers: ['propietario', 'marketing'], spends: false },
  'anuncio.crear': { label: 'Crear una campaña en Meta, en pausa', approvers: ['propietario'], spends: true },
  'anuncio.activar': { label: 'Activar una campaña', approvers: ['propietario'], spends: true },
  'anuncio.presupuesto': { label: 'Cambiar el presupuesto de una campaña', approvers: ['propietario'], spends: true },
  'anuncio.pausar': { label: 'Pausar una campaña', approvers: ['propietario'], spends: false },
  'masivo.enviar': { label: 'Envío de WhatsApp a varias personas', approvers: ['propietario', 'marketing'], spends: true },
  'simulado.mensaje': { label: 'Mensaje (simulado)', approvers: ['propietario', 'marketing', 'asesor'], spends: false },
  'simulado.publicacion': { label: 'Publicación (simulada)', approvers: ['propietario', 'marketing'], spends: false },
  'simulado.anuncio': { label: 'Anuncio con gasto (simulado)', approvers: ['propietario'], spends: true },
} as const satisfies Record<string, { label: string; approvers: readonly Role[]; spends: boolean }>;
export type ProposalKind = keyof typeof PROPOSAL_KINDS;

/** Las que se crean a mano desde la pantalla de aprobaciones. */
export const SIMULATED_KINDS = ['simulado.mensaje', 'simulado.publicacion', 'simulado.anuncio'] as const;

export function isProposalKind(kind: string): kind is ProposalKind {
  return Object.hasOwn(PROPOSAL_KINDS, kind);
}

export function canApprove(role: Role, kind: string): boolean {
  return isProposalKind(kind) && (PROPOSAL_KINDS[kind].approvers as readonly Role[]).includes(role);
}

export const createProposalInput = z
  .object({
    kind: z.enum(SIMULATED_KINDS),
    summary: z.string().trim().min(1).max(200),
    payload: z.object({ text: z.string().trim().min(1).max(4096) }),
    maxSpendMinor: z.int().min(1).max(1_000_000_000_000).optional(),
    currency: z.string().regex(/^[A-Z]{3}$/, 'Moneda en tres letras, p. ej. EUR').optional(),
    expiresInMinutes: z.int().min(1).max(7 * 24 * 60).default(24 * 60),
  })
  .refine((v) => (v.maxSpendMinor !== undefined) === (v.currency !== undefined), 'El gasto necesita importe y moneda')
  .refine((v) => PROPOSAL_KINDS[v.kind].spends === (v.maxSpendMinor !== undefined), 'El gasto máximo no corresponde a este tipo');
export type CreateProposal = z.infer<typeof createProposalInput>;

/** Quien aprueba devuelve la huella de lo que vio en pantalla. */
export const approveInput = z.object({ payloadHash: z.string().regex(/^[0-9a-f]{64}$/) });
export const rejectInput = z.object({ reason: z.string().trim().min(1).max(500) });
export const resolveInput = z.object({
  result: z.enum(['executed', 'failed']),
  note: z.string().trim().min(1).max(500),
});

export interface Proposal {
  id: string;
  kind: string;
  conversationId: string | null;
  contactName: string | null;
  origin: 'human' | 'ai' | 'rule';
  /** En qué se basa, cuando la preparó la IA. */
  basis: AiBasis | null;
  summary: string;
  payload: Record<string, unknown>;
  payloadHash: string;
  maxSpendMinor: number | null;
  currency: string | null;
  state: ProposalState;
  createdBy: string | null;
  createdByName: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  externalId: string | null;
  error: string | null;
  expiresAt: string;
  createdAt: string;
}

// ─── Configuración ──────────────────────────────────────────────────────────

const timeZone = z.string().max(64).refine((v) => {
  try {
    new Intl.DateTimeFormat('es', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}, 'Zona horaria desconocida');

export const businessProfileInput = z.object({
  name: z.string().trim().min(1).max(160),
  country: z.string().regex(/^[A-Z]{2}$/, 'País en dos letras, p. ej. ES'),
  currency: z.string().regex(/^[A-Z]{3}$/, 'Moneda en tres letras, p. ej. EUR'),
  timeZone,
});
export type BusinessProfile = { [K in keyof z.infer<typeof businessProfileInput>]: string | null };

export const emergencyStopInput = z.object({ active: z.boolean(), reason: z.string().trim().min(1).max(500) });
export interface EmergencyStop {
  active: boolean;
  reason: string | null;
  changedAt: string;
}

/** Permiso de Meta para responder a mano en Messenger hasta 7 días después. */
export const messengerSettingsInput = z.object({ humanAgent: z.boolean() });
export type MessengerSettings = z.infer<typeof messengerSettingsInput>;

export interface AuditEntry {
  id: number;
  at: string;
  actorType: 'user' | 'system';
  actorName: string | null;
  action: string;
  entity: string | null;
  entityId: string | null;
  detail: Record<string, unknown>;
  ip: string | null;
}
