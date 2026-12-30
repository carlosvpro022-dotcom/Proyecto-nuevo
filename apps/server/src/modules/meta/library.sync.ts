import { Inject, Injectable } from '@nestjs/common';
import type { Product, Template } from '@nexus/contracts';
import { Db } from '../../common/db.js';
import { GraphReader } from './graph.reader.js';

/** Trae a la base de datos lo que hay en Meta. La API lee la copia y no necesita la credencial. */
@Injectable()
export class LibrarySync {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(GraphReader) private readonly graph: GraphReader,
  ) {}

  async run(): Promise<void> {
    const config = this.graph.config.whatsapp;
    if (!config) return this.save('connection', { connected: false, phone: null, verifiedName: null, quality: null, error: null });
    try {
      const phone = await this.graph.get<Record<string, string>>('whatsapp', config.phoneNumberId, {
        fields: 'display_phone_number,verified_name,quality_rating',
      });
      await this.save('connection', {
        connected: true,
        phone: phone['display_phone_number'] ?? null,
        verifiedName: phone['verified_name'] ?? null,
        quality: phone['quality_rating'] ?? null,
        error: null,
      });
      const waba = config.accountId;
      const templates = await this.graph.list<Template & { status: string }>(
        'whatsapp',
        `${waba}/message_templates`,
        { fields: 'name,language,status,category,components', limit: '200' },
        1000,
      );
      await this.save(
        'templates',
        templates
          .filter((t) => t.status === 'APPROVED')
          .map(({ name, language, category, components }) => ({ name, language, category, components })),
      );
      await this.save('products', await this.products(waba));
    } catch (error) {
      // Se conserva la última copia buena.
      await this.db.query(
        `insert into meta_cache (key, data) values ('connection', $1)
         on conflict (key) do update set data = meta_cache.data || $1, synced_at = now()`,
        [{ connected: true, error: (error as Error).message.slice(0, 300) }],
      );
    }
  }

  private async products(waba: string): Promise<Product[]> {
    const catalogs = await this.graph.list<{ id: string }>('whatsapp', `${waba}/product_catalogs`, { fields: 'id' }, 25);
    const products: Product[] = [];
    for (const { id } of catalogs) {
      const fields = 'retailer_id,name,description,price,availability,image_url';
      for (const p of await this.graph.list<Record<string, string>>('whatsapp', `${id}/products`, { fields, limit: '100' }, 1000)) {
        products.push({
          catalogId: id,
          retailerId: p['retailer_id'] ?? '',
          name: p['name'] ?? '',
          description: p['description'] ?? null,
          price: p['price'] ?? null,
          availability: p['availability'] ?? null,
          imageUrl: p['image_url'] ?? null,
        });
      }
    }
    return products;
  }

  private async save(key: string, data: unknown): Promise<void> {
    await this.db.query(
      `insert into meta_cache (key, data) values ($1, $2) on conflict (key) do update set data = $2, synced_at = now()`,
      [key, JSON.stringify(data)],
    );
  }
}
