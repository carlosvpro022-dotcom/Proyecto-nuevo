import { Inject, Injectable } from '@nestjs/common';
import type { MessagePayload, StoredMessage } from '../conversations/outgoing.js';
import { StorageClient } from '../files/storage.client.js';
import { GraphWriter } from './graph.writer.js';
import { DestinationRejected, type OutboundAction } from './outbound.gateway.js';

const ATTACHMENTS: Record<string, string> = { image: 'image', video: 'video', audio: 'audio', sticker: 'file', document: 'file' };

/** Traduce lo aprobado a lo que entienden Messenger y la página. */
@Injectable()
export class FacebookGateway {
  constructor(
    @Inject(GraphWriter) private readonly graph: GraphWriter,
    @Inject(StorageClient) private readonly storage: StorageClient,
  ) {}

  async deliver(action: OutboundAction): Promise<{ externalId: string }> {
    const page = this.graph.config.page?.id;
    if (!page) throw new DestinationRejected('La página de Facebook no está conectada');
    if (action.kind.startsWith('pagina.')) return { externalId: await this.onPage(page, action) };
    return { externalId: await this.message(page, action) };
  }

  private async message(page: string, { executionId, kind, payload, lateReply }: OutboundAction): Promise<string> {
    const { to, message } = payload as unknown as MessagePayload;
    const recipient = { id: to.userId };
    const post = (body: object) => this.graph.send<{ message_id?: string }>('page', `${page}/messages`, { recipient, ...body });

    if (kind === 'messenger.lectura') {
      await post({ sender_action: 'mark_seen' });
      return `lectura-${executionId}`;
    }
    if (message.type === 'reaction') {
      await post(
        message.emoji
          ? { sender_action: 'react', payload: { message_id: message.target, reaction: message.emoji } }
          : { sender_action: 'unreact', payload: { message_id: message.target } },
      );
      return `reaccion-${executionId}`;
    }
    const data = await post({
      // Pasadas 24 h solo vale la respuesta escrita por una persona, con el permiso de Meta.
      ...(lateReply ? { messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' } : { messaging_type: 'RESPONSE' }),
      ...('replyTo' in message && message.replyTo ? { reply_to: { mid: message.replyTo } } : {}),
      // Vuelve en el eco: permite reconocer un envío cuya respuesta se perdió.
      message: { ...(await this.content(page, message)), metadata: executionId },
    });
    if (!data.message_id) throw new Error('Messenger aceptó la petición sin dar identificador');
    return data.message_id;
  }

  private async content(page: string, m: StoredMessage): Promise<object> {
    if (m.type === 'text') return { text: m.text };
    const type = ATTACHMENTS[m.type];
    if (!type || !('fileId' in m)) throw new DestinationRejected('Messenger no admite este tipo de mensaje');
    return { attachment: { type, payload: { attachment_id: await this.upload(page, type, m.fileId, m.mime, m.filename) } } };
  }

  /** Subir un archivo no comunica nada a nadie: si falla, se sabe que el mensaje no salió. */
  private async upload(page: string, type: string, fileId: string, mime: string, filename: string | null): Promise<string> {
    try {
      const form = new FormData();
      form.set('message', JSON.stringify({ attachment: { type, payload: { is_reusable: true } } }));
      form.set('filedata', await this.storage.blob(fileId, mime), filename ?? 'archivo');
      const { attachment_id: id } = await this.graph.send<{ attachment_id?: string }>('page', `${page}/message_attachments`, form);
      if (!id) throw new Error('Meta no dio identificador');
      return id;
    } catch (e) {
      throw new DestinationRejected(`No se pudo subir el archivo: ${(e as Error).message}`);
    }
  }

  private async onPage(page: string, { kind, payload }: OutboundAction): Promise<string> {
    const { message, link, fileId, target } = payload as { message: string; link?: string; fileId?: string; target: string };
    const found = (id: string | undefined) => {
      if (!id) throw new Error('Facebook aceptó la petición sin dar identificador');
      return id;
    };
    const done = (r: { success?: boolean }) => {
      if (!r.success) throw new Error('Facebook no confirmó el cambio');
      return target;
    };
    switch (kind) {
      case 'pagina.publicar': {
        if (!fileId) return found((await this.graph.send<{ id?: string }>('page', `${page}/feed`, { message, ...(link ? { link } : {}) })).id);
        const form = new FormData();
        if (message) form.set('caption', message);
        const photo = await this.storage.blob(fileId, 'image/jpeg').catch(() => {
          throw new DestinationRejected('No se pudo leer la foto');
        });
        form.set('source', photo, 'foto');
        return found((await this.graph.send<{ post_id?: string }>('page', `${page}/photos`, form)).post_id);
      }
      case 'pagina.editar':
        return done(await this.graph.send('page', target, { message }));
      case 'pagina.borrar':
        return done(await this.graph.send('page', target));
      case 'pagina.responder':
        return found((await this.graph.send<{ id?: string }>('page', `${target}/comments`, { message })).id);
      default:
        throw new DestinationRejected('Operación desconocida');
    }
  }
}
