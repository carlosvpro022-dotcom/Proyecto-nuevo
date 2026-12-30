import { Inject, Injectable } from '@nestjs/common';
import type { Product, Template, WhatsAppLibrary } from '@nexus/contracts';
import { Db } from '../../common/db.js';

/** Lo que el worker trajo de Meta (`library.sync.ts`). */
@Injectable()
export class LibraryService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async read(): Promise<WhatsAppLibrary> {
    const { rows } = await this.db.query<{ key: string; data: unknown; synced_at: Date }>('select * from meta_cache');
    const find = <T>(key: string) => rows.find((r) => r.key === key)?.data as T | undefined;
    return {
      connection: find<WhatsAppLibrary['connection']>('connection') ?? null,
      templates: find<Template[]>('templates') ?? [],
      products: find<Product[]>('products') ?? [],
      syncedAt: rows.find((r) => r.key === 'templates')?.synced_at.toISOString() ?? null,
    };
  }
}
