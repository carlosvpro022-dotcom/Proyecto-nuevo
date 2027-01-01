import { Inject, Injectable } from '@nestjs/common';
import { MAX_FILE_BYTES } from '@nexus/contracts';
import { META_CONFIG, type MetaAccount, type MetaConfig } from '../../common/config.js';
import { GRAPH_VERSION } from './graph.version.js';

/** Lectura de Meta. No sabe escribir: eso solo lo hace `modules/outbound`. */
@Injectable()
export class GraphReader {
  constructor(@Inject(META_CONFIG) readonly config: MetaConfig) {}

  async get<T>(as: MetaAccount, path: string, query: Record<string, string> = {}): Promise<T> {
    const res = await this.fetch(`${this.config.graphUrl}/${GRAPH_VERSION}/${path}?${new URLSearchParams(query)}`, as);
    const data = (await res.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
    if (!res.ok || !data) throw new Error(data?.error?.message ?? `Meta respondió ${res.status}`);
    return data;
  }

  async list<T>(as: MetaAccount, path: string, query: Record<string, string>, max: number): Promise<T[]> {
    const items: T[] = [];
    let after = '';
    do {
      const page = await this.get<{ data?: T[]; paging?: { next?: string; cursors?: { after?: string } } }>(as, path, {
        ...query,
        ...(after ? { after } : {}),
      });
      items.push(...(page.data ?? []));
      after = page.paging?.next ? (page.paging.cursors?.after ?? '') : '';
    } while (after && items.length < max);
    return items;
  }

  /** Qué dice Meta de una credencial nuestra. Exige la de la aplicación. */
  async inspect(as: MetaAccount): Promise<{ is_valid?: boolean; expires_at?: number; data_access_expires_at?: number }> {
    const { app } = this.config;
    const token = this.config[as]?.token;
    if (!app || !token) throw new Error('Falta la aplicación de Meta');
    const res = await fetch(`${this.config.graphUrl}/${GRAPH_VERSION}/debug_token?${new URLSearchParams({ input_token: token })}`, {
      headers: { authorization: `Bearer ${app.id}|${app.secret}` },
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => null)) as { data?: { is_valid?: boolean }; error?: { message?: string } } | null;
    if (!res.ok || !body?.data) throw new Error(body?.error?.message ?? `Meta respondió ${res.status}`);
    return body.data;
  }

  /** Adjunto de WhatsApp: el identificador da una dirección que exige la credencial. */
  async download(mediaId: string): Promise<{ bytes: Buffer; mime: string }> {
    const media = await this.get<{ url: string; mime_type: string }>('whatsapp', encodeURIComponent(mediaId), {
      phone_number_id: this.config.whatsapp?.phoneNumberId ?? '',
    });
    return { bytes: (await this.bytes(media.url, 'whatsapp')).bytes, mime: media.mime_type };
  }

  /** Adjunto de Messenger: la dirección viene en el aviso y no necesita credencial. */
  async downloadUrl(url: string): Promise<{ bytes: Buffer; mime: string }> {
    return this.bytes(url);
  }

  private async bytes(address: string, as?: MetaAccount): Promise<{ bytes: Buffer; mime: string }> {
    // Un aviso no puede hacernos visitar cualquier sitio, ni llevar allí nuestra credencial.
    const url = new URL(address);
    const trusted = url.protocol === 'https:' && /(^|\.)(fbsbx|facebook|fbcdn|whatsapp)\.(com|net)$/.test(url.hostname);
    if (!trusted && url.origin !== new URL(this.config.graphUrl).origin) throw new Error('Meta devolvió una dirección inesperada');
    const res = await this.fetch(url.toString(), as);
    if (!res.ok) throw new Error(`La descarga respondió ${res.status}`);
    // Se cuenta lo que llega, no lo que dice la cabecera.
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      if ((size += chunk.length) > MAX_FILE_BYTES) throw new Error('El archivo es demasiado grande');
      chunks.push(chunk);
    }
    return { bytes: Buffer.concat(chunks), mime: res.headers.get('content-type') ?? 'application/octet-stream' };
  }

  private fetch(url: string, as?: MetaAccount): Promise<Response> {
    const token = as && this.config[as]?.token;
    if (as && !token) throw new Error('Canal sin conectar');
    return fetch(url, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(60_000),
    });
  }
}
