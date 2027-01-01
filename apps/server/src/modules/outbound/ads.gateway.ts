import { Inject, Injectable } from '@nestjs/common';
import type { AdPayload } from '@nexus/contracts';
import { StorageClient } from '../files/storage.client.js';
import { CAMPAIGN_FIELDS, expectedOf, observedOf, remoteName, targetingFor, type RemoteCampaign, type Snapshot } from '../marketing/ads.mapping.js';
import { GraphReader } from '../meta/graph.reader.js';
import { GraphWriter } from './graph.writer.js';
import { DestinationRejected, type OutboundAction } from './outbound.gateway.js';

const BUTTONS = {
  whatsapp: { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } },
  messenger: { type: 'MESSAGE_PAGE', value: { app_destination: 'MESSENGER' } },
};

/**
 * Crea, activa, cambia y pausa campañas. La campaña nace en pausa y lo que
 * lleva dentro, listo: así activarla o pausarla es un solo paso, sin estados a medias.
 */
@Injectable()
export class AdsGateway {
  constructor(
    @Inject(GraphWriter) private readonly graph: GraphWriter,
    @Inject(GraphReader) private readonly reader: GraphReader,
    @Inject(StorageClient) private readonly storage: StorageClient,
  ) {}

  async deliver({ kind, payload }: OutboundAction): Promise<{ externalId: string }> {
    const { ads, page } = this.graph.config;
    if (!ads || !page) throw new DestinationRejected('La cuenta publicitaria no está conectada');
    const p = payload as unknown as AdPayload;
    if (kind === 'anuncio.crear') return { externalId: await this.create(ads.account, page.id, p) };
    const target = p.target!;
    if (kind === 'anuncio.pausar') await this.change(target, { status: 'PAUSED' });
    else {
      await this.assertSame(target, p);
      if (kind === 'anuncio.activar') await this.change(target, { status: 'ACTIVE' });
      else if (kind === 'anuncio.presupuesto') await this.change(p.adset!, { lifetime_budget: p.budgetMinor, end_time: p.endsAt });
      else throw new DestinationRejected('Operación desconocida');
    }
    return { externalId: target };
  }

  private async create(account: string, page: string, p: AdPayload): Promise<string> {
    // Las piezas sueltas no publican nada: se preparan antes, y si algo falla no queda ninguna campaña.
    const creatives: Array<{ name: string; id: string }> = [];
    for (const ad of p.ads) {
      const name = remoteName(ad.name, ad.adId);
      const id = await this.safely(async () => this.made(`${account}/adcreatives`, {
        name,
        object_story_spec: {
          page_id: page,
          link_data: {
            name: ad.headline, message: ad.body, ...(ad.description ? { description: ad.description } : {}),
            image_hash: await this.image(account, ad.fileId),
            link: p.destination === 'whatsapp' ? 'https://api.whatsapp.com/send' : `https://m.me/${page}`,
            call_to_action: BUTTONS[p.destination],
          },
        },
      }));
      creatives.push({ name, id });
    }
    const campaign = await this.made(`${account}/campaigns`, {
      name: remoteName(p.name, p.campaignId), objective: 'OUTCOME_ENGAGEMENT', status: 'PAUSED', buying_type: 'AUCTION', is_adset_budget_sharing_enabled: false,
      special_ad_categories: p.isFinancial ? ['FINANCIAL_PRODUCTS_SERVICES'] : ['NONE'],
      ...(p.isFinancial ? { special_ad_category_country: [p.country] } : {}),
    });
    try {
      const adset = await this.made(`${account}/adsets`, {
        name: remoteName(p.name, p.campaignId), campaign_id: campaign, status: 'ACTIVE',
        destination_type: p.destination.toUpperCase(), optimization_goal: 'CONVERSATIONS', billing_event: 'IMPRESSIONS', bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
        promoted_object: { page_id: page },
        // Total y con fecha de fin: es lo máximo que Meta puede cobrar por esta campaña.
        lifetime_budget: p.budgetMinor, end_time: p.endsAt, ...(Date.parse(p.startsAt) > Date.now() ? { start_time: p.startsAt } : {}),
        targeting: targetingFor(p.audience.targeting, p.country, p.placements),
      });
      for (const c of creatives) await this.made(`${account}/ads`, { name: c.name, adset_id: adset, status: 'ACTIVE', creative: { creative_id: c.id } });
    } catch (e) {
      if (!(e instanceof DestinationRejected)) throw e;
      // Si no se puede retirar lo que quedó a medias, queda en duda: la lectura de Meta lo encontrará.
      await this.graph.send('ads', campaign).catch(() => {
        throw new Error(`Meta rechazó parte de la campaña y no se pudo retirar: ${e.message}`);
      });
      throw e;
    }
    return campaign;
  }

  /** Justo antes de gastar se mira Meta otra vez: lo aprobado tiene que seguir siendo lo que hay. */
  private async assertSame(target: string, p: AdPayload): Promise<void> {
    const found = observedOf(await this.safely(() => this.reader.get<RemoteCampaign>('ads', target, { fields: CAMPAIGN_FIELDS })));
    const wanted = expectedOf({ ...p, budgetMinor: p.before?.budgetMinor ?? p.budgetMinor, endsAt: p.before?.endsAt ?? p.endsAt });
    if ((['budget', 'end', 'placements', 'audience'] satisfies Array<keyof Snapshot>).some((k) => wanted[k] !== found[k])) {
      throw new DestinationRejected('La campaña cambió en Meta después de aprobar esto. Revisa las diferencias');
    }
  }

  private async image(account: string, fileId: string): Promise<string> {
    const bytes = Buffer.from(await (await this.storage.blob(fileId, 'image/jpeg')).arrayBuffer()).toString('base64');
    const { images } = await this.graph.send<{ images?: Record<string, { hash?: string }> }>('ads', `${account}/adimages`, { bytes });
    const hash = Object.values(images ?? {})[0]?.hash;
    if (!hash) throw new Error('Meta no dio identificador');
    return hash;
  }

  private async made(path: string, body: object): Promise<string> {
    const { id } = await this.graph.send<{ id?: string }>('ads', path, body);
    if (!id) throw new Error('Meta aceptó la petición sin dar identificador');
    return id;
  }

  private async change(id: string, body: object): Promise<void> {
    if (!(await this.graph.send<{ success?: boolean }>('ads', id, body)).success) throw new Error('Meta no confirmó el cambio');
  }

  /** Leer, o subir una imagen, no cambia nada que gaste: si falla, se sabe que la operación no salió. */
  private async safely<T>(work: () => Promise<T>): Promise<T> {
    return work().catch((e: Error) => {
      throw new DestinationRejected(e.message);
    });
  }
}
