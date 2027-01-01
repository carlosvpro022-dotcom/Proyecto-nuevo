import type { Channel } from './conversations.js';

export interface Money {
  currency: string;
  minor: number;
}

/** Panel general. Cada cifra es la misma que enseña su página de detalle. */
export interface Dashboard {
  from: string;
  to: string;
  /** Zona horaria de los días del periodo: la misma que en Resultados. */
  timeZone: string;
  /** Lo que espera ahora mismo a quien pregunta. */
  pending: { approvals: number; unknown: number; unread: number; waiting: number; waitingSince: string | null; overdueTasks: number };
  responses: { answered: number; medianSeconds: number | null; slowSeconds: number | null };
  funnel: Array<{ id: string; name: string; count: number; totals: Money[] }>;
  sales: { count: number; totals: Money[] };
  /** Solo propietario y marketing. */
  ads: {
    connected: boolean;
    currency: string | null;
    spendMinor: number;
    salesCurrency: string | null;
    sales: number;
    revenueMinor: number;
    /** Vendido por cada unidad gastada. Null si no se gastó o las monedas no coinciden. */
    ratio: number | null;
  } | null;
  ai: { spentMicros: number; monthlyCapUsd: number | null } | null;
}

export interface ResponseItem {
  conversationId: string;
  contactName: string;
  channel: Channel;
  receivedAt: string;
  answeredAt: string | null;
  seconds: number;
  byName: string | null;
}
export interface Responses {
  timeZone: string;
  /** Las que esperan ahora, y las contestadas en el periodo, de la más lenta a la más rápida. */
  waiting: ResponseItem[];
  answered: ResponseItem[];
}

/** `critical`: algo no funciona o está a punto de dejar de funcionar. */
export interface Alert {
  code: 'worker' | 'cola' | 'abandonados' | 'lectura' | 'credencial' | 'version' | 'ia' | 'copia';
  level: 'critical' | 'warning';
  title: string;
  detail: string;
  href: string | null;
}
