import { z } from 'zod';

/** Modelos que se pueden elegir. El precio de cada uno lo conoce el worker. */
export const AI_MODELS = {
  'claude-opus-5-6': 'Claude Opus 5.6 (el más capaz de los tres)',
  'claude-sonnet-5-6': 'Claude Sonnet 5.6 (la mitad de precio)',
  'claude-haiku-5-5': 'Claude Haiku 5.5 (el más barato y el menos capaz)',
} as const;
export type AiModel = keyof typeof AI_MODELS;
export const AI_MODEL_IDS = Object.keys(AI_MODELS) as [AiModel, ...AiModel[]];

export const AI_TASKS = {
  analizar: 'Resumen y clasificación', responder: 'Borrador de respuesta', investigar: 'Investigación de mercado', redactar: 'Textos de anuncio', recomendar: 'Recomendaciones de campañas',
} as const;
export type AiTask = keyof typeof AI_TASKS;
/** Las que trabajan sobre una conversación. */
export type ConversationTask = 'analizar' | 'responder';
export const aiRunInput = z.object({ task: z.enum(['analizar', 'responder']) });

export type AiRunState = 'queued' | 'running' | 'done' | 'failed' | 'skipped';
/** Por qué una ejecución no dio resultado. Nada de esto impide atender a mano. */
export const AI_REASONS = {
  apagada: 'La inteligencia artificial está apagada',
  sin_tope: 'Falta fijar el tope de gasto mensual',
  tope: 'Se ha alcanzado el tope de gasto de este mes',
  sin_conectar: 'La cuenta de Anthropic no está conectada',
  credencial: 'Anthropic no acepta la credencial',
  saturada: 'Anthropic no está disponible ahora',
  tardanza: 'Anthropic tardó demasiado',
  pausa: 'Anthropic lleva varios fallos seguidos: los automáticos esperan unos minutos',
  rechazada: 'El modelo no quiso responder a esto',
  no_valida: 'La respuesta del modelo no tenía el formato pedido',
  error: 'La petición a Anthropic falló',
  interrumpida: 'La ejecución se interrumpió',
  cambio: 'Lo que tenía que leer cambió mientras tanto',
  respondida: 'Ya la había respondido una persona',
  no_se_puede: 'Ahora no se puede escribir a este contacto',
  sin_datos: 'Todavía no hay datos suficientes',
} as const;
export type AiReason = keyof typeof AI_REASONS;

export const AI_INTENTS = {
  informacion: 'Pide información', cotizacion: 'Pide precio o condiciones', solicitud: 'Quiere contratar', seguimiento: 'Pregunta por algo en curso',
  reclamo: 'Reclamación', baja: 'No quiere más mensajes', otro: 'Otro asunto',
} as const;
export const AI_INTEREST = { alto: 'Interés alto', medio: 'Interés medio', bajo: 'Interés bajo' } as const;

/** De dónde sale lo que dice la IA. El texto se copia: cambiar el conocimiento no cambia lo ya mostrado. */
export type AiSource = { kind: 'conocimiento'; id: string; title: string; text: string } | { kind: 'mensajes'; count: number };

export interface AiAnalysis {
  summary: string;
  intent: keyof typeof AI_INTENTS;
  interest: keyof typeof AI_INTEREST;
  interestReason: string;
  nextStep: string;
  /** El cliente intentó dar órdenes a la IA. */
  suspicious: boolean;
  warnings: string[];
}
export interface AiDraft {
  text: string;
  /** Datos que harían falta y no están en el conocimiento. */
  missing: string[];
  suspicious: boolean;
  /** Para revisar con más cuidado antes de aprobar. */
  warnings: string[];
  /** Cifras, enlaces o contactos que no constan en ningún sitio: con uno solo, no hay borrador que aprobar. */
  blocked: string[];
}
/** Lo que acompaña a una propuesta de la IA. */
export interface AiBasis {
  sources: AiSource[];
  missing: string[];
  warnings: string[];
  suspicious: boolean;
}

export interface AiStatus {
  /** Null: se puede usar. */
  unavailable: AiReason | null;
}
export interface AiConversation extends AiStatus {
  working: ConversationTask[];
  analysis: (AiAnalysis & { at: string; messages: number; outdated: boolean }) | null;
  /** El último borrador pedido, cuando no llegó a ser una propuesta. */
  noDraft: { at: string; reason: AiReason | null; blocked: string[]; missing: string[] } | null;
}

export const aiSettingsInput = z.object({
  enabled: z.boolean(),
  model: z.enum(AI_MODEL_IDS),
  autoDraft: z.boolean(),
  autoAnalysis: z.boolean(),
  /** Dólares: es la moneda en la que cobra Anthropic. */
  monthlyCapUsd: z.int('El tope va en dólares enteros').min(1).max(10_000).nullable(),
}).refine((v) => !v.enabled || v.monthlyCapUsd !== null, 'Para encenderla hay que fijar un tope mensual');
export type AiSettingsInput = z.infer<typeof aiSettingsInput>;
export interface AiSettings extends AiSettingsInput, AiStatus {
  connected: boolean;
  /** Millonésimas de dólar gastadas este mes, contando lo que está en marcha. */
  spentMicros: number;
  month: { runs: number; failed: number; drafts: number; approved: number };
}

export const KNOWLEDGE_KINDS = {
  producto: 'Producto o servicio', precio: 'Precio o tasa', requisito: 'Requisitos', politica: 'Política o condición', horario: 'Horario y contacto', tono: 'Cómo hablamos',
} as const;
export type KnowledgeKind = keyof typeof KNOWLEDGE_KINDS;
export const KNOWLEDGE_MAX_CHARS = 40_000;
export const knowledgeInput = z.object({
  kind: z.enum(Object.keys(KNOWLEDGE_KINDS) as [KnowledgeKind, ...KnowledgeKind[]]),
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(4000),
  isActive: z.boolean(),
});
export type KnowledgeInput = z.infer<typeof knowledgeInput>;
export interface KnowledgeItem extends KnowledgeInput {
  id: string;
  updatedAt: string;
  updatedByName: string | null;
}

export interface AiRun {
  id: string;
  task: AiTask;
  state: AiRunState;
  reason: AiReason | null;
  requestedByName: string | null;
  conversationId: string | null;
  isCase: boolean;
  model: string | null;
  promptVersion: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costMicros: number;
  costIsEstimate: boolean;
  at: string;
}

// ─── Evaluación ─────────────────────────────────────────────────────────────

export const EVALUATION_GOAL = { cases: 50, usefulPercent: 80 };
export const aiCaseInput = z.object({
  title: z.string().trim().min(1).max(120),
  messages: z.array(z.object({ from: z.enum(['cliente', 'negocio']), text: z.string().trim().min(1).max(2000) })).min(1).max(30)
    .refine((m) => m.some((x) => x.from === 'cliente'), 'Falta algún mensaje del cliente'),
  conversationId: z.uuid().optional(),
});
export type AiCaseInput = z.infer<typeof aiCaseInput>;
export const VERDICTS = { util: 'Útil tal cual o con retoques', cambios: 'Necesita cambios de fondo', no_sirve: 'No sirve' } as const;
export type Verdict = keyof typeof VERDICTS;
export const verdictInput = z.object({
  runId: z.uuid(),
  verdict: z.enum(['util', 'cambios', 'no_sirve']),
  invents: z.boolean(),
});
export interface AiCase extends Required<Pick<AiCaseInput, 'title' | 'messages'>> {
  id: string;
  run: {
    id: string;
    state: AiRunState;
    reason: AiReason | null;
    draft: AiDraft | null;
    sources: AiSource[];
    verdict: Verdict | null;
    invents: boolean | null;
  } | null;
}

/** «Cliente: …» y «Negocio: …», una intervención por línea. Una línea sin etiqueta sigue a la anterior. */
export function parseTranscript(text: string): AiCaseInput['messages'] {
  const out: AiCaseInput['messages'] = [];
  for (const line of text.split('\n')) {
    const found = /^\s*(cliente|negocio)\s*:\s*(.*)$/i.exec(line);
    if (found) out.push({ from: found[1]!.toLowerCase() as 'cliente' | 'negocio', text: found[2]!.trim() });
    else if (line.trim() && out.length) out.at(-1)!.text = `${out.at(-1)!.text}\n${line.trim()}`.trim();
    else if (line.trim()) out.push({ from: 'cliente', text: line.trim() });
  }
  return out.filter((m) => m.text);
}
export const transcriptText = (messages: AiCaseInput['messages']) =>
  messages.map((m) => `${m.from === 'cliente' ? 'Cliente' : 'Negocio'}: ${m.text}`).join('\n');

export const usdText = (micros: number) =>
  new Intl.NumberFormat('es', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: micros && micros < 10_000 ? 4 : 2 }).format(micros / 1_000_000);
