import { Controller, Inject, Injectable, Sse, type MessageEvent, type OnApplicationShutdown } from '@nestjs/common';
import { ROLES } from '@nexus/contracts';
import pg from 'pg';
import { interval, map, merge, Observable, share, Subject, takeUntil, timer } from 'rxjs';
import { CONFIG, type Config } from '../../common/config.js';
import { Roles } from '../auth/access.js';

/** Al cerrarse, el navegador vuelve a conectar y se comprueba de nuevo la sesión. */
const RENEW_MS = 10 * 60_000;

/** Escucha los avisos de la base de datos mientras haya pantallas abiertas. */
@Injectable()
export class EventsService implements OnApplicationShutdown {
  private readonly closing = new Subject<void>();
  readonly changes: Observable<string>;

  constructor(@Inject(CONFIG) config: Config) {
    this.changes = new Observable<string>((out) => {
      let client: pg.Client | undefined;
      let retry: NodeJS.Timeout | undefined;
      let stopped = false;
      const connect = () => {
        const c = new pg.Client({ connectionString: config.DATABASE_URL, connectionTimeoutMillis: 5_000, keepAlive: true });
        client = c;
        let failed = false;
        const again = () => {
          if (stopped || failed) return;
          failed = true;
          void c.end().catch(() => {});
          retry = setTimeout(connect, 3_000);
        };
        c.on('error', again);
        c.on('end', again);
        c.on('notification', (n) => out.next(n.payload ?? ''));
        // Tras una reconexión pudo perderse algo: vacío significa «vuelve a leerlo todo».
        c.connect().then(() => c.query('listen nexus')).then(() => out.next(''), again);
      };
      connect();
      return () => {
        stopped = true;
        clearTimeout(retry);
        void client?.end().catch(() => {});
      };
    }).pipe(share());
  }

  stream(): Observable<MessageEvent> {
    return merge(
      this.changes.pipe(map((id) => ({ data: { conversationId: id || null } }))),
      // Mantiene viva la conexión a través de los intermediarios.
      interval(25_000).pipe(map(() => ({ type: 'latido', data: {} }))),
    ).pipe(takeUntil(merge(this.closing, timer(RENEW_MS))));
  }

  onApplicationShutdown() {
    this.closing.next();
  }
}

/** Solo viaja el identificador de lo que cambió; el contenido se pide aparte, con permisos. */
@Controller('events')
export class EventsController {
  constructor(@Inject(EventsService) private readonly events: EventsService) {}

  @Sse()
  @Roles(...ROLES)
  stream() {
    return this.events.stream();
  }
}
