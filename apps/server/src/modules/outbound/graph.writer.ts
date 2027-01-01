import { Inject, Injectable } from '@nestjs/common';
import { META_CONFIG, type MetaAccount, type MetaConfig } from '../../common/config.js';
import { GRAPH_VERSION } from '../meta/graph.version.js';
import { DestinationRejected } from './outbound.gateway.js';

const UPLOAD_MS = 120_000;
const SEND_MS = 30_000;
/** Fallos de red en los que la petición no llegó a salir. */
const NOT_SENT = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'];

/** El único código que escribe en Meta. Solo lo usan las pasarelas de este directorio. */
@Injectable()
export class GraphWriter {
  constructor(@Inject(META_CONFIG) readonly config: MetaConfig) {}

  /** Sin `body`, borra. Un rechazo claro es `DestinationRejected`; cualquier otro error deja la duda. */
  async send<T>(as: MetaAccount, path: string, body?: object): Promise<T> {
    const token = this.config[as]?.token;
    if (!token) throw new DestinationRejected('Canal sin conectar');
    this.assertAllowed(as, path, body);
    const form = body instanceof FormData;
    let res: Response;
    try {
      res = await fetch(`${this.config.graphUrl}/${GRAPH_VERSION}/${path}`, {
        method: body ? 'POST' : 'DELETE',
        headers: { authorization: `Bearer ${token}`, ...(body && !form ? { 'content-type': 'application/json' } : {}) },
        body: form ? body : body ? JSON.stringify(body) : null,
        signal: AbortSignal.timeout(form ? UPLOAD_MS : SEND_MS),
      });
    } catch (e) {
      const code = ((e as Error).cause as { code?: string } | undefined)?.code;
      if (code && NOT_SENT.includes(code)) throw new DestinationRejected('No se pudo conectar con Meta');
      throw e;
    }
    if (res.ok) return (await res.json()) as T;
    const { error } = ((await res.json().catch(() => null)) ?? {}) as {
      error?: { code?: number; message?: string; error_data?: { details?: string } };
    };
    // Un 5xx no aclara si llegó a salir.
    if (!error || res.status >= 500) throw new Error(`Meta respondió ${res.status}`);
    throw new DestinationRejected(`${error.error_data?.details ?? error.message ?? 'Rechazado'} (${error.code ?? res.status})`);
  }

  /** Un entorno de pruebas con credenciales reales no puede escribir a clientes, publicar ni gastar. */
  private assertAllowed(as: MetaAccount, path: string, body?: object): void {
    const only = this.config.onlyTo;
    if (!only) return;
    const b = (body ?? {}) as { to?: string; recipient?: string | { id?: string }; status?: string };
    const to = b.to ?? (typeof b.recipient === 'object' ? b.recipient.id : b.recipient);
    const harmless = as === 'whatsapp' && (path.endsWith('/media') || b.status === 'read');
    if (harmless || (as !== 'ads' && path.endsWith('/messages') && to && only.includes(to))) return;
    throw new DestinationRejected('Este entorno no es el de producción y solo escribe a los destinos de prueba');
  }
}
