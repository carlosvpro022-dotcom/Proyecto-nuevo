import { Inject, Injectable } from '@nestjs/common';
import { META_CONFIG, type MetaConfig } from '../../common/config.js';
import type { StoredMessage, WhatsAppPayload } from '../conversations/outgoing.js';
import { StorageClient } from '../files/storage.client.js';
import { GRAPH_VERSION } from '../meta/graph.reader.js';
import { DestinationRejected, type OutboundAction } from './outbound.gateway.js';

const UPLOAD_MS = 120_000;
const SEND_MS = 30_000;
/** Fallos de red en los que la petición no llegó a salir. */
const NOT_SENT = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'];

/** El único código que escribe en WhatsApp. */
@Injectable()
export class WhatsAppGateway {
  constructor(
    @Inject(META_CONFIG) private readonly config: MetaConfig | null,
    @Inject(StorageClient) private readonly storage: StorageClient,
  ) {}

  async deliver({ executionId, kind, payload }: OutboundAction): Promise<{ externalId: string }> {
    if (kind === 'whatsapp.lectura') {
      await this.post({ status: 'read', message_id: payload['messageId'] });
      return { externalId: `lectura-${executionId}` };
    }
    const { to, message } = payload as unknown as WhatsAppPayload;
    const content = await this.content(message);
    const data = await this.post({
      recipient_type: 'individual',
      ...(to.phone ? { to: to.phone } : { recipient: to.userId }),
      // Vuelve en los avisos de estado: permite reconocer un envío cuya respuesta se perdió.
      biz_opaque_callback_data: executionId,
      ...('replyTo' in message && message.replyTo ? { context: { message_id: message.replyTo } } : {}),
      ...content,
    });
    const id = data.messages?.[0]?.id;
    if (!id) throw new Error('WhatsApp aceptó la petición sin dar identificador');
    return { externalId: id };
  }

  private async content(m: StoredMessage): Promise<Record<string, unknown>> {
    switch (m.type) {
      case 'text':
        return { type: 'text', text: { body: m.text, preview_url: /https?:\/\//.test(m.text) } };
      case 'template': {
        const part = (type: string, values: string[]) =>
          values.length ? [{ type, parameters: values.map((text) => ({ type: 'text', text })) }] : [];
        const components = [...part('header', m.header), ...part('body', m.body)];
        return { type: 'template', template: { name: m.name, language: { code: m.language }, ...(components.length ? { components } : {}) } };
      }
      case 'location': {
        const { latitude, longitude, name, address } = m;
        return { type: 'location', location: { latitude, longitude, name, address } };
      }
      case 'reaction':
        return { type: 'reaction', reaction: { message_id: m.target, emoji: m.emoji } };
      case 'products': {
        const one = m.retailerIds.length === 1;
        return {
          type: 'interactive',
          interactive: one
            ? {
                type: 'product',
                ...(m.text ? { body: { text: m.text } } : {}),
                action: { catalog_id: m.catalogId, product_retailer_id: m.retailerIds[0] },
              }
            : {
                type: 'product_list',
                header: { type: 'text', text: 'Catálogo' },
                body: { text: m.text ?? 'Estos son los productos' },
                action: {
                  catalog_id: m.catalogId,
                  sections: [{ title: 'Productos', product_items: m.retailerIds.map((id) => ({ product_retailer_id: id })) }],
                },
              },
        };
      }
      default: {
        const media = {
          id: await this.upload(m.fileId, m.mime, m.filename),
          ...(m.caption && m.type !== 'audio' && m.type !== 'sticker' ? { caption: m.caption } : {}),
          ...(m.type === 'document' && m.filename ? { filename: m.filename } : {}),
        };
        return { type: m.type, [m.type]: media };
      }
    }
  }

  /** Subir un archivo no comunica nada a nadie: si falla, se sabe que el mensaje no salió. */
  private async upload(fileId: string, mime: string, filename: string | null): Promise<string> {
    try {
      const bytes = await (await this.storage.get(fileId)).arrayBuffer();
      const form = new FormData();
      form.set('messaging_product', 'whatsapp');
      form.set('type', mime);
      form.set('file', new Blob([bytes], { type: mime }), filename ?? 'archivo');
      const res = await this.request('media', { body: form }, UPLOAD_MS);
      const data = (await res.json()) as { id?: string; error?: { message?: string } };
      if (!data.id) throw new Error(data.error?.message ?? `Meta respondió ${res.status}`);
      return data.id;
    } catch (e) {
      throw new DestinationRejected(`No se pudo subir el archivo: ${(e as Error).message}`);
    }
  }

  private async post(body: object): Promise<{ messages?: Array<{ id?: string }> }> {
    let res: Response;
    try {
      res = await this.request(
        'messages',
        { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', ...body }) },
        SEND_MS,
      );
    } catch (e) {
      const code = ((e as Error).cause as { code?: string } | undefined)?.code;
      if (code && NOT_SENT.includes(code)) throw new DestinationRejected('No se pudo conectar con WhatsApp');
      throw e;
    }
    if (res.ok) return (await res.json()) as { messages?: Array<{ id?: string }> };
    const { error } = ((await res.json().catch(() => null)) ?? {}) as {
      error?: { code?: number; message?: string; error_data?: { details?: string } };
    };
    // Un 5xx no aclara si el mensaje llegó a salir.
    if (!error || res.status >= 500) throw new Error(`WhatsApp respondió ${res.status}`);
    throw new DestinationRejected(`${error.error_data?.details ?? error.message ?? 'Rechazado'} (${error.code ?? res.status})`);
  }

  private request(path: string, init: RequestInit, ms: number): Promise<Response> {
    if (!this.config) throw new DestinationRejected('WhatsApp no está conectado');
    const { META_GRAPH_URL, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN } = this.config;
    return fetch(`${META_GRAPH_URL}/${GRAPH_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/${path}`, {
      ...init,
      method: 'POST',
      headers: { ...init.headers, authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(ms),
    });
  }
}
