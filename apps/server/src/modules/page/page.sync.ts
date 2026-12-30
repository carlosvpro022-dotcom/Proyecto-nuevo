import { Inject, Injectable } from '@nestjs/common';
import { Db } from '../../common/db.js';
import { GraphReader } from '../meta/graph.reader.js';

const LIMIT = 50;
const COMMENTS = 100;

interface RemoteComment {
  id: string;
  message?: string;
  created_time?: string;
  from?: { id?: string; name?: string };
  parent?: { id?: string };
}
interface RemotePost {
  id: string;
  message?: string;
  created_time: string;
  permalink_url?: string;
  full_picture?: string;
  comments?: { data?: RemoteComment[] };
}

/** Copia las últimas publicaciones y sus comentarios: repara lo que un aviso perdido no trajo. */
@Injectable()
export class PageSync {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(GraphReader) private readonly graph: GraphReader,
  ) {}

  async run(): Promise<void> {
    const page = this.graph.config.page;
    if (!page) return this.report({ connected: false, name: null, error: null });
    try {
      const startedAt = (await this.db.query<{ now: Date }>('select now() now')).rows[0]!.now;
      const { name } = await this.graph.get<{ name?: string }>('page', page.id, { fields: 'name' });
      const { data: posts = [] } = await this.graph.get<{ data?: RemotePost[] }>('page', `${page.id}/published_posts`, {
        fields: `id,message,created_time,permalink_url,full_picture,comments.limit(${COMMENTS}).filter(stream){id,message,created_time,from,parent}`,
        limit: String(LIMIT),
      });
      for (const p of posts) await this.save(page.id, p, startedAt);
      // Lo que debería estar y no está, se borró en Facebook. Lo publicado durante la lectura no cuenta.
      const oldest = posts.length === LIMIT ? posts.map((p) => new Date(p.created_time)).sort((a, b) => +a - +b)[0]! : new Date(0);
      await this.db.query(
        `update page_posts set removed_at = now()
          where removed_at is null and published_at > $1 and created_at < $2 and published_at < $2 and external_id <> all($3)`,
        [oldest, startedAt, posts.map((p) => p.id)],
      );
      await this.report({ connected: true, name: name ?? null, error: null });
    } catch (error) {
      await this.report({ connected: true, error: (error as Error).message.slice(0, 300) });
    }
  }

  private async save(pageId: string, p: RemotePost, startedAt: Date): Promise<void> {
    await this.db.query(
      `insert into page_posts (external_id, message, permalink, image_url, published_at) values ($1, $2, $3, $4, $5)
       on conflict (external_id) do update set message = $2, permalink = $3, image_url = $4, removed_at = null
        where (page_posts.message, page_posts.permalink, page_posts.image_url, page_posts.removed_at)
              is distinct from ($2, $3, $4, null::timestamptz)`,
      [p.id, p.message ?? null, p.permalink_url ?? null, p.full_picture ?? null, new Date(p.created_time)],
    );
    for (const c of p.comments?.data ?? []) {
      await this.db.query(
        `insert into page_comments (external_id, post_external_id, parent_external_id, author_name, from_page, message, commented_at)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (external_id) do update set message = $6, author_name = coalesce($4, page_comments.author_name)
          where (page_comments.message, page_comments.author_name)
                is distinct from ($6, coalesce($4, page_comments.author_name))`,
        [c.id, p.id, c.parent?.id ?? null, c.from?.name ?? null, c.from?.id === pageId, c.message ?? null, new Date(c.created_time ?? Date.now())],
      );
    }
    const comments = p.comments?.data ?? [];
    if (comments.length < COMMENTS) {
      await this.db.query(
        `update page_comments set removed_at = now()
          where post_external_id = $1 and removed_at is null and commented_at < $2::timestamptz - interval '1 minute' and external_id <> all($3)`,
        [p.id, startedAt, comments.map((c) => c.id)],
      );
    }
  }

  private async report(data: { connected: boolean; name?: string | null; error: string | null }): Promise<void> {
    await this.db.query(
      `insert into meta_cache (key, data) values ('page', $1)
       on conflict (key) do update set data = meta_cache.data || $1, synced_at = now()`,
      [data],
    );
  }
}
