import type { DraftRule } from '@nexus/contracts';
import type { Queryable } from '../../common/db.js';

export const RULE = `id, name, kind, enabled, keyword, match_type "matchType", reply_text "replyText",
  active_from "activeFrom", active_to "activeTo", priority`;

const ORDER: DraftRule['kind'][] = ['keyword', 'welcome', 'away'];
/** Descanso por regla y contacto. La bienvenida va una sola vez. */
const COOLDOWN_MINUTES: Record<DraftRule['kind'], number> = { welcome: Infinity, away: 60, keyword: 5 };

export function minutesOfDay(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return get('hour') * 60 + get('minute');
}

/** El tramo puede cruzar la medianoche, p. ej. de 20:00 a 09:00. */
export function withinSchedule(rule: Pick<DraftRule, 'activeFrom' | 'activeTo'>, minute: number): boolean {
  const { activeFrom: from, activeTo: to } = rule;
  if (from === null || to === null) return true;
  return from <= to ? minute >= from && minute < to : minute >= from || minute < to;
}

export function keywordMatches(rule: Pick<DraftRule, 'keyword' | 'matchType'>, text: string | null): boolean {
  const needle = rule.keyword?.toLowerCase().trim();
  const hay = text?.toLowerCase().trim();
  if (!needle || !hay) return false;
  if (rule.matchType === 'equals') return hay === needle;
  return rule.matchType === 'starts_with' ? hay.startsWith(needle) : hay.includes(needle);
}

/** Regla aplicable: palabra clave, luego bienvenida, luego ausencia; a igualdad, la prioridad. */
export async function pickRule(
  q: Queryable,
  input: { contactId: string; text: string | null; isFirst: boolean; now?: Date },
): Promise<DraftRule | null> {
  const now = input.now ?? new Date();
  const { rows } = await q.query<DraftRule & { firedAt: Date | null; timeZone: string | null }>(
    `select r.*, f.fired_at "firedAt", (select time_zone from business_profile) "timeZone"
       from (select ${RULE}, created_at from draft_rules where enabled) r
       left join rule_firings f on f.rule_id = r.id and f.contact_id = $1
      order by r.priority desc, r.created_at`,
    [input.contactId],
  );
  const minute = minutesOfDay(now, rows[0]?.timeZone ?? 'UTC');
  const applies = (r: (typeof rows)[number]) =>
    (r.kind !== 'keyword' || keywordMatches(r, input.text)) &&
    (r.kind !== 'welcome' || input.isFirst) &&
    withinSchedule(r, minute) &&
    (!r.firedAt || now.getTime() - r.firedAt.getTime() >= COOLDOWN_MINUTES[r.kind] * 60_000);
  const rule = ORDER.flatMap((kind) => rows.filter((r) => r.kind === kind)).find(applies);
  if (!rule) return null;
  await q.query(
    `insert into rule_firings (rule_id, contact_id, fired_at) values ($1, $2, $3)
     on conflict (rule_id, contact_id) do update set fired_at = $3`,
    [rule.id, input.contactId, now],
  );
  return rule;
}
