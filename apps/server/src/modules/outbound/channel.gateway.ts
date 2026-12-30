import { Inject, Injectable } from '@nestjs/common';
import { DestinationRejected, OutboundGateway, type OutboundAction } from './outbound.gateway.js';
import { FacebookGateway } from './facebook.gateway.js';
import { WhatsAppGateway } from './whatsapp.gateway.js';

/** Lleva cada operación a su canal. */
@Injectable()
export class ChannelGateway extends OutboundGateway {
  constructor(
    @Inject(WhatsAppGateway) private readonly whatsapp: WhatsAppGateway,
    @Inject(FacebookGateway) private readonly facebook: FacebookGateway,
  ) {
    super();
  }

  async deliver(action: OutboundAction): Promise<{ externalId: string }> {
    if (action.kind.startsWith('whatsapp.')) return this.whatsapp.deliver(action);
    if (action.kind.startsWith('messenger.') || action.kind.startsWith('pagina.')) return this.facebook.deliver(action);
    if (action.kind.startsWith('simulado.')) return { externalId: `simulado-${action.executionId}` };
    throw new DestinationRejected('Destino no disponible');
  }
}
