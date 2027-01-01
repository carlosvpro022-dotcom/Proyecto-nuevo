import { Inject, Injectable } from '@nestjs/common';
import type { Alert } from '@nexus/contracts';
import { Db } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { QUEUES } from '../jobs/queues.js';
import type { CredentialReport } from '../meta/credential.report.js';
import { GRAPH_REVIEW_BY, GRAPH_VERSION } from '../meta/graph.version.js';

/** El worker da señal cada 15 segundos. */
const SILENT_AFTER = '2 minutes';
const STUCK_AFTER = '5 minutes';
const BACKUP_EVERY = '26 hours';
const DAY = 86_400_000;
const EXPIRY_WARNING_DAYS = 14;
const EXPIRY_CRITICAL_DAYS = 3;

const WORK: Record<string, string> = {
  [QUEUES.executions]: 'salidas aprobadas', [QUEUES.webhooks]: 'avisos de Meta', [QUEUES.files]: 'adjuntos', [QUEUES.erasures]: 'borrados de datos',
  [QUEUES.profiles]: 'nombres de Messenger', [QUEUES.library]: 'lecturas de Meta', [QUEUES.sends]: 'envíos a varios', [QUEUES.lookups]: 'consultas a Meta', [QUEUES.ai]: 'tareas de IA',
};
const ACCOUNTS = {
  whatsapp: { name: 'WhatsApp', href: '/atencion/whatsapp' },
  page: { name: 'la página de Facebook', href: '/marketing/pagina' },
  ads: { name: 'la cuenta publicitaria', href: '/marketing' },
};
const CACHE = { connection: ACCOUNTS.whatsapp, page: ACCOUNTS.page, ads: ACCOUNTS.ads };

interface State {
  silent: boolean;
  lastPulse: Date | null;
  stuck: Array<{ queue: string; n: number; since: string }>;
  failed: Array<{ queue: string; n: number }>;
  errors: Array<{ key: keyof typeof CACHE; error: string }>;
  credentials: { unwatched: boolean; accounts: CredentialReport[] } | null;
  aiRefused: boolean;
  backup: Date | null;
  backupLate: boolean;
}

/** Lo que necesita que alguien actúe. Se calcula al preguntar: no depende de ningún proceso que pueda pararse. */
@Injectable()
export class AlertsService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list(now = new Date()): Promise<Alert[]> {
    const { rows } = await this.db.query<State>(STATE);
    const s = rows[0]!;
    const alerts: Alert[] = [];
    const add = (code: Alert['code'], level: Alert['level'], title: string, detail: string, href: string | null = null) => alerts.push({ code, level, title, detail, href });
    const what = (list: Array<{ queue: string; n: number }>) => list.map((x) => `${x.n} de ${WORK[x.queue] ?? x.queue}`).join(', ');

    if (s.silent) {
      add('worker', 'critical', 'El proceso que envía y recibe está parado',
        `${s.lastPulse ? `Sin señal desde el ${say(s.lastPulse)}.` : 'Nunca ha dado señal.'} Lo aprobado no sale y los mensajes nuevos no aparecen. Nada se pierde: sigue donde estaba en cuanto arranque.`);
    }
    if (s.stuck.length) {
      add('cola', 'critical', 'Hay trabajo atascado',
        `Sin terminar: ${what(s.stuck)}. Lo más antiguo espera desde el ${say(new Date(s.stuck.map((x) => x.since).sort()[0]!))}.`);
    }
    if (s.failed.length) {
      add('abandonados', 'critical', 'Hay trabajos que no se pudieron terminar', `Abandonados tras muchos intentos: ${what(s.failed)}. Cuando se arregle la causa, el propietario puede reintentarlos.`);
    }
    for (const c of s.credentials?.accounts ?? []) {
      const { name, href } = ACCOUNTS[c.account];
      const days = c.expiresAt ? (Date.parse(c.expiresAt) - now.getTime()) / DAY : Infinity;
      if (c.valid === false || days <= 0) add('credencial', 'critical', `La credencial de ${name} no sirve`, 'Caducó o se retiró. Hay que crear otra en Meta y ponerla en el servidor.', href);
      else if (days <= EXPIRY_WARNING_DAYS) {
        add('credencial', days <= EXPIRY_CRITICAL_DAYS ? 'critical' : 'warning', `La credencial de ${name} caduca pronto`,
          `Deja de servir el ${say(new Date(c.expiresAt!))}. Renuévala antes en Meta y cámbiala en el servidor.`, href);
      } else if (c.error && !s.errors.some((e) => CACHE[e.key] === ACCOUNTS[c.account])) add('credencial', 'warning', `No se sabe cuándo caduca la credencial de ${name}`, answer(c.error), href);
    }
    if (s.credentials?.unwatched) add('credencial', 'warning', 'Nadie vigila cuándo caducan las credenciales de Meta', 'Faltan META_APP_ID y META_APP_SECRET en el worker.');
    for (const e of s.errors) {
      const { name, href } = CACHE[e.key];
      add('lectura', 'warning', `Falló la última lectura de ${name}`, `${answer(e.error)}. Se vuelve a intentar cada diez minutos.`, href);
    }
    if (s.aiRefused) add('ia', 'warning', 'Anthropic rechaza la credencial', 'La IA no trabaja. La atención manual no cambia.', '/ia');
    if (s.backupLate) {
      add('copia', 'warning', s.backup ? 'La copia de seguridad va con retraso' : 'Todavía no hay ninguna copia de seguridad',
        s.backup ? `La última es del ${say(s.backup)}. Tiene que hacerse cada día.` : 'Tiene que hacerse cada día, desde el servidor.');
    }
    if (now >= new Date(GRAPH_REVIEW_BY)) {
      add('version', 'warning', 'Toca revisar la versión de Meta', `Se usa la ${GRAPH_VERSION}. Meta retira las versiones de anuncios al cabo de un año, más o menos: hay que mirar la fecha y actualizarla.`);
    }
    return alerts.sort((a, b) => Number(b.level === 'critical') - Number(a.level === 'critical'));
  }

  /** Repetir un trabajo es inofensivo: cada uno comprueba si ya está hecho. */
  async retry(actor: Actor): Promise<{ retried: number }> {
    return this.db.tx(async (q) => {
      const { rows } = await q.query<{ queue: string; ref_id: string }>(
        `update jobs_outbox set failed_at = null, attempts = 0, dispatched_at = null, run_at = now() where failed_at is not null returning queue, ref_id`,
      );
      // Al abandonar un adjunto se dio por perdido: hay que volver a pedirlo.
      const files = rows.filter((r) => r.queue === QUEUES.files).map((r) => r.ref_id);
      await q.query(`update files set state = 'pending' where state = 'error' and id = any($1)`, [files]);
      await this.audit.record(q, actor, 'trabajos.reintentados', null, { count: rows.length });
      return { retried: rows.length };
    });
  }
}

const answer = (error: string) => (/fetch failed|timeout|aborted/i.test(error) ? 'No se pudo conectar con Meta' : `Meta contestó: ${error}`);

const say = (d: Date) => {
  const text = new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(d);
  return `${text} (UTC)`;
};

const STATE = `
  with waiting as (
    select queue, count(*) n, min(greatest(run_at, created_at)) since from jobs_outbox
     where done_at is null and failed_at is null and greatest(run_at, created_at) < now() - interval '${STUCK_AFTER}' group by queue),
  failed as (select queue, count(*) n from jobs_outbox where failed_at is not null group by queue)
  select not exists (select 1 from system_marks where name = 'worker' and at > now() - interval '${SILENT_AFTER}') silent,
         (select at from system_marks where name = 'worker') "lastPulse",
         (select coalesce(jsonb_agg(waiting order by queue), '[]') from waiting) stuck,
         (select coalesce(jsonb_agg(failed order by queue), '[]') from failed) failed,
         (select coalesce(jsonb_agg(jsonb_build_object('key', key, 'error', data ->> 'error')), '[]') from meta_cache
           where key in ('connection', 'page', 'ads') and (data ->> 'connected')::boolean and data ->> 'error' is not null) errors,
         (select detail from system_marks where name = 'credenciales') credentials,
         coalesce((select reason = 'credencial' from ai_runs where started_at is not null and finished_at is not null order by finished_at desc limit 1), false) "aiRefused",
         (select at from system_marks where name = 'copia') backup,
         not exists (select 1 from system_marks where name = 'copia' and at > now() - interval '${BACKUP_EVERY}') "backupLate"`;
