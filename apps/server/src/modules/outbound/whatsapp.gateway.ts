import { Inject, Injectable } from '@nestjs/common';
import type { MessagePayload, StoredMessage } from '../conversations/outgoing.js';
import { StorageClient } from '../files/storage.client.js';
import { GraphWriter } from './graph.writer.js';
import { DestinationRejected, type OutboundAction } from './outbound.gateway.js';

/** Traduce lo aprobado a lo que entiende WhatsApp. */
@Injectable()
export class WhatsAppGateway {
  constructor(
    @Inject(GraphWriter) private readonly graph: GraphWriter,
    @Inject(StorageClient) private readonly storage: StorageClient,
  ) {}

  async deliver({ executionId, kind, payload }: OutboundAction): Promise<{ externalId: string }> {
    if (kind === 'whatsapp.lectura') {
      await this.post({ status: 'read', message_id: payload['messageId'] });
      return { externalId: `lectura-${executionId}` };
    }
    const { to, message } = payload as unknown as MessagePayload;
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
      const form = new FormData();
      form.set('messaging_product', 'whatsapp');
      form.set('type', mime);
      form.set('file', await this.storage.blob(fileId, mime), filename ?? 'archivo');
      const data = await this.graph.send<{ id?: string }>('whatsapp', `${this.account()}/media`, form);
      if (!data.id) throw new Error('Meta no dio identificador');
      return data.id;
    } catch (e) {
      throw new DestinationRejected(`No se pudo subir el archivo: ${(e as Error).message}`);
    }
  }

  private async post(body: object): Promise<{ messages?: Array<{ id?: string }> }> {
    return this.graph.send('whatsapp', `${this.account()}/messages`, { messaging_product: 'whatsapp', ...body });
  }

  private account(): string {
    const id = this.graph.config.whatsapp?.phoneNumberId;
    if (!id) throw new DestinationRejected('WhatsApp no está conectado');
    return id;
  }
}
