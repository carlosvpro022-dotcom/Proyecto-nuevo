import { z } from 'zod';

const message = z.string().trim().max(5000);

/** Todo lo de la página nace como propuesta: aprobarla es un paso aparte. */
export const pageActionInput = z
  .discriminatedUnion('action', [
    z.object({
      action: z.literal('publicar'),
      message: message.default(''),
      link: z.url({ protocol: /^https?$/ }).max(2000).optional(),
      fileId: z.uuid().optional(),
      publishAt: z.iso.datetime({ offset: true }).optional(),
    }),
    z.object({ action: z.literal('editar'), postId: z.uuid(), message: message.min(1) }),
    z.object({ action: z.literal('borrar'), postId: z.uuid() }),
    z.object({ action: z.literal('responder'), commentId: z.uuid(), message: message.min(1) }),
  ])
  .refine((v) => v.action !== 'publicar' || v.message || v.fileId || v.link, 'Escribe algo o añade una foto')
  .refine((v) => v.action !== 'publicar' || !(v.link && v.fileId), 'Elige foto o enlace: Facebook no admite los dos');
export type PageAction = z.infer<typeof pageActionInput>;

export interface PageComment {
  id: string;
  parentId: string | null;
  authorName: string | null;
  fromPage: boolean;
  message: string | null;
  at: string;
}
export interface PagePost {
  id: string;
  message: string | null;
  permalink: string | null;
  imageUrl: string | null;
  publishedAt: string;
  /** Facebook solo deja cambiar lo publicado desde esta aplicación. */
  editable: boolean;
  comments: PageComment[];
}
export interface FacebookPage {
  /** Null: el worker aún no ha informado. */
  connection: { connected: boolean; name: string | null; error: string | null } | null;
  posts: PagePost[];
  syncedAt: string | null;
}
