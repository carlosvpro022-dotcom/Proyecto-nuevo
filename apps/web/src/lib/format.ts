import type { Conversation } from '@nexus/contracts';

const TIME = new Intl.DateTimeFormat('es', { hour: '2-digit', minute: '2-digit' });
const DATE = new Intl.DateTimeFormat('es', { day: '2-digit', month: '2-digit', year: '2-digit' });
const WEEKDAY = new Intl.DateTimeFormat('es', { weekday: 'long' });
const FULL = new Intl.DateTimeFormat('es', { weekday: 'long', day: 'numeric', month: 'long' });

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const daysAgo = (d: Date) => Math.round((startOfDay(new Date()) - startOfDay(d)) / 86_400_000);

export const clock = (iso: string) => TIME.format(new Date(iso));

/** Hora si es de hoy, «ayer», el día de la semana o la fecha. */
export function shortDate(iso: string): string {
  const d = new Date(iso);
  const days = daysAgo(d);
  if (days === 0) return TIME.format(d);
  if (days === 1) return 'Ayer';
  return days < 7 ? WEEKDAY.format(d) : DATE.format(d);
}
export function dayTitle(iso: string): string {
  const d = new Date(iso);
  const days = daysAgo(d);
  return days === 0 ? 'Hoy' : days === 1 ? 'Ayer' : FULL.format(d);
}
export function bytes(n: number | null): string {
  if (n === null) return '';
  if (n < 1024) return `${n} B`;
  return n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;
}
/** Tiempo que queda para escribir con texto libre, o null si ya no se puede. */
export function timeLeft(closesAt: string | null, now: number): string | null {
  const ms = closesAt ? new Date(closesAt).getTime() - now : 0;
  if (ms <= 0) return null;
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 48) return `${Math.floor(hours / 24)} días`;
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  return hours ? `${hours} h ${minutes} min` : `${minutes} min`;
}

/** Cuánto se tarda: «8 min», «3 h 20 min», «2 días». */
export function duration(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.round(hours / 24)} días`;
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

const TYPES: Record<string, string> = {
  image: 'Foto', video: 'Vídeo', audio: 'Audio', sticker: 'Sticker', document: 'Documento', location: 'Ubicación',
  contacts: 'Contacto', order: 'Pedido', products: 'Productos', template: 'Plantilla',
  unsupported: 'Mensaje que no se puede mostrar aquí',
};
export const typeName = (type: string) => TYPES[type] ?? 'Mensaje';

export const toClock = (minutes: number | null) =>
  minutes === null ? '' : `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
export function toMinutes(clockTime: string): number | null {
  const m = /^(\d{2}):(\d{2})/.exec(clockTime);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Qué se puede escribir ahora. `extended`: Messenger, solo una persona y hasta 7 días. */
export function windowOf(c: Conversation, now: number): { state: 'open' | 'extended' | 'closed'; left: string | null } {
  const open = timeLeft(c.windowClosesAt, now);
  if (open) return { state: 'open', left: open };
  const extended = timeLeft(c.extendedUntil, now);
  return { state: extended ? 'extended' : 'closed', left: extended };
}
