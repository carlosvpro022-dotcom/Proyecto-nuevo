import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { mediaKind, type FacebookPage, type PageAction, type PagePost } from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';

/** Si el sistema estuvo parado, una publicación no sale con más retraso que este. */
const LATE_HOURS = 2;
const MAX_AHEAD_DAYS = 90;

/** Prepara cambios en la página. No ejecuta ninguno: cada uno es una propuesta por aprobar. */
@Injectable()
export class PageService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async read(): Promise<FacebookPage> {
    const cache = await this.db.query<{ data: FacebookPage['connection']; synced_at: Date }>(
      `select data, synced_at from meta_cache where key = 'page'`,
    );
    const { rows } = await this.db.query<PagePost>(
      `select p.id, p.message, p.permalink, p.image_url "imageUrl", p.published_at "publishedAt", p.proposal_id is not null editable,
              (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'authorName', c.author_name, 'fromPage', c.from_page,
                        'message', c.message, 'at', c.commented_at,
                        'parentId', (select x.id from page_comments x where x.external_id = c.parent_external_id)) order by c.commented_at), '[]')
                 from page_comments c where c.post_external_id = p.external_id and c.removed_at is null) comments
         from page_posts p where p.removed_at is null order by p.published_at desc limit 50`,
    );
    return {
      connection: cache.rows[0]?.data ?? null,
      posts: rows,
      syncedAt: cache.rows[0]?.synced_at.toISOString() ?? null,
    };
  }

  async propose(actor: Actor, input: PageAction): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      const { summary, payload } = await this.prepare(q, actor, input);
      const publishAt = 'publishAt' in payload ? payload.publishAt : null;
      const { rows } = await q.query<{ id: string }>(
        `insert into action_proposals (kind, origin, summary, payload, state, created_by, expires_at)
         values ($1, 'human', $2, $3, 'pending', $4, coalesce($5::timestamptz + make_interval(hours => $6), now() + interval '7 days'))
         returning id`,
        [`pagina.${input.action}`, summary, payload, actor.id, publishAt, LATE_HOURS],
      );
      const id = rows[0]!.id;
      await this.audit.record(q, actor, 'propuesta.creada', { entity: 'proposal', id }, { kind: `pagina.${input.action}` });
      return { id };
    });
  }

  /** `target` y `before` permiten comprobar, al salir, que se actúa sobre lo mismo que se vio. */
  private async prepare(q: Queryable, actor: Actor, input: PageAction) {
    switch (input.action) {
      case 'publicar': {
        const { message, link, fileId } = input;
        if (fileId) {
          const { rows } = await q.query<{ mime: string }>(`select mime from files where id = $1 and state = 'ready' and created_by = $2`, [
            fileId,
            actor.id,
          ]);
          if (!rows[0] || mediaKind(rows[0].mime).kind !== 'image') throw new BadRequestException('Elige una foto JPG o PNG');
        }
        let publishAt: string | undefined;
        if (input.publishAt) {
          const ahead = new Date(input.publishAt).getTime() - Date.now();
          if (ahead < 0) throw new BadRequestException('La hora programada ya ha pasado');
          if (ahead > MAX_AHEAD_DAYS * 86_400_000) throw new BadRequestException(`Se puede programar hasta ${MAX_AHEAD_DAYS} días antes`);
          publishAt = new Date(input.publishAt).toISOString();
        }
        return {
          summary: publishAt ? 'Publicación programada' : 'Publicación nueva',
          payload: { message, ...(link ? { link } : {}), ...(fileId ? { fileId } : {}), ...(publishAt ? { publishAt } : {}) },
        };
      }
      case 'editar':
      case 'borrar': {
        const { rows } = await q.query<{ target: string; before: string | null; editable: boolean }>(
          `select external_id target, message before, proposal_id is not null editable from page_posts where id = $1 and removed_at is null`,
          [input.postId],
        );
        if (!rows[0]) throw new NotFoundException('Esa publicación ya no existe');
        const { editable, ...post } = rows[0];
        if (input.action === 'borrar') return { summary: 'Borrar la publicación', payload: post };
        if (!editable) throw new ConflictException('Facebook solo deja cambiar lo publicado desde Nexus');
        return { summary: 'Cambiar el texto de la publicación', payload: { ...post, message: input.message } };
      }
      case 'responder': {
        const { rows } = await q.query<{ target: string; before: string | null; author: string | null }>(
          `select external_id target, message before, author_name author from page_comments where id = $1 and removed_at is null`,
          [input.commentId],
        );
        if (!rows[0]) throw new NotFoundException('Ese comentario ya no existe');
        const { author, ...comment } = rows[0];
        return { summary: `Respuesta al comentario de ${author ?? 'una persona'}`, payload: { ...comment, message: input.message } };
      }
    }
  }
}
