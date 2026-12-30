import { Inject, Injectable } from '@nestjs/common';
import { MAX_FILE_BYTES } from '@nexus/contracts';
import { META_CONFIG, type MetaConfig } from '../../common/config.js';

/** Publicada el 04/11/2026. Cambiarla exige repasar los cambios que anuncie Meta. */
export const GRAPH_VERSION = 'v27.0';

/** Lectura de Meta. No sabe escribir: eso solo lo hace `modules/outbound`. */
@Injectable()
export class GraphReader {
  constructor(@Inject(META_CONFIG) readonly config: MetaConfig | null) {}

  async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    const config = this.require();
    const res = await this.fetch(`${config.META_GRAPH_URL}/${GRAPH_VERSION}/${path}?${new URLSearchParams(query)}`);
    const data = (await res.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
    if (!res.ok || !data) throw new Error(data?.error?.message ?? `Meta respondió ${res.status}`);
    return data;
  }

  async list<T>(path: string, query: Record<string, string>, max: number): Promise<T[]> {
    const items: T[] = [];
    let after = '';
    do {
      const page = await this.get<{ data?: T[]; paging?: { next?: string; cursors?: { after?: string } } }>(path, {
        ...query,
        ...(after ? { after } : {}),
      });
      items.push(...(page.data ?? []));
      after = page.paging?.next ? (page.paging.cursors?.after ?? '') : '';
    } while (after && items.length < max);
    return items;
  }

  async download(mediaId: string): Promise<{ bytes: Buffer; mime: string }> {
    const config = this.require();
    const media = await this.get<{ url: string; mime_type: string }>(encodeURIComponent(mediaId), {
      phone_number_id: config.WHATSAPP_PHONE_NUMBER_ID,
    });
    // La descarga lleva nuestra credencial: solo puede ir a Meta.
    const url = new URL(media.url);
    const trusted = url.protocol === 'https:' && /(^|\.)(fbsbx|facebook|fbcdn|whatsapp)\.(com|net)$/.test(url.hostname);
    if (!trusted && url.origin !== new URL(config.META_GRAPH_URL).origin) throw new Error('Meta devolvió una dirección inesperada');
    const res = await this.fetch(url.toString());
    if (!res.ok) throw new Error(`La descarga respondió ${res.status}`);
    if (Number(res.headers.get('content-length') ?? 0) > MAX_FILE_BYTES) throw new Error('El archivo es demasiado grande');
    return { bytes: Buffer.from(await res.arrayBuffer()), mime: media.mime_type };
  }

  private fetch(url: string): Promise<Response> {
    return fetch(url, {
      headers: { authorization: `Bearer ${this.require().WHATSAPP_ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(60_000),
    });
  }

  private require(): MetaConfig {
    if (!this.config) throw new Error('WhatsApp no está conectado');
    return this.config;
  }
}
