import { Inject, Injectable } from '@nestjs/common';
import { DestinationRejected, OutboundGateway, type OutboundAction } from './outbound.gateway.js';
import { AdsGateway } from './ads.gateway.js';
import { FacebookGateway } from './facebook.gateway.js';
import { WhatsAppGateway } from './whatsapp.gateway.js';

/** Lleva cada operación a su canal. */
@Injectable()
export class ChannelGateway extends OutboundGateway {
  constructor(
    @Inject(WhatsAppGateway) private readonly whatsapp: WhatsAppGateway,
    @Inject(FacebookGateway) private readonly facebook: FacebookGateway,
    @Inject(AdsGateway) private readonly ads: AdsGateway,
  ) {
    super();
  }

  async deliver(action: OutboundAction): Promise<{ externalId: string }> {
    if (action.kind.startsWith('whatsapp.')) return this.whatsapp.deliver(action);
    if (action.kind.startsWith('messenger.') || action.kind.startsWith('pagina.')) return this.facebook.deliver(action);
    if (action.kind.startsWith('anuncio.')) return this.ads.deliver(action);
    // No sale nada todavía: abre la lista, y cada mensaje sale después por su cuenta.
    if (action.kind === 'masivo.enviar') return { externalId: `lista-${action.executionId}` };
    if (action.kind.startsWith('simulado.')) return { externalId: `simulado-${action.executionId}` };
    throw new DestinationRejected('Destino no disponible');
  }
}
