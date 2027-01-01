import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  Controller, Get, HttpException, Inject, NotFoundException, Param, ParseUUIDPipe, PayloadTooLargeException, Post, Query, Req, Res, BadRequestException,
} from '@nestjs/common';
import { mediaKind, ROLES, type FileInfo } from '@nexus/contracts';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Db } from '../../common/db.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { viewerParams, VISIBLE } from '../conversations/access.js';
import { StorageClient } from './storage.client.js';

/** Lo único que el navegador muestra. HTML, SVG, PDF y cualquier otra cosa se descarga. */
const INLINE = [
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'video/mp4', 'video/3gpp', 'audio/aac', 'audio/amr', 'audio/mpeg', 'audio/mp4', 'audio/ogg',
];

const uploadQuery = z.object({
  name: z.string().trim().min(1).max(200),
  mime: z.string().toLowerCase().regex(/^[a-z]+\/[a-z0-9.+-]{1,100}$/).catch('application/octet-stream'),
});

@Controller('files')
export class FilesController {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(StorageClient) private readonly storage: StorageClient,
  ) {}

  /** El cuerpo son los bytes tal cual: pasan al almacén sin quedarse en memoria. */
  @Post()
  @Roles(...ROLES)
  async upload(@Session() s: CurrentSession, @Req() req: Request, @Query(new ZodPipe(uploadQuery)) q: z.infer<typeof uploadQuery>): Promise<FileInfo> {
    const size = Number(req.get('content-length'));
    if (!req.is('application/octet-stream') || !(size > 0)) throw new BadRequestException('Archivo vacío o mal enviado');
    const { maxBytes } = mediaKind(q.mime);
    if (size > maxBytes) {
      throw new PayloadTooLargeException(`Se admiten hasta ${Math.floor((maxBytes / 1024 / 1024) * 10) / 10} MB en este tipo de archivo`);
    }
    const { rows } = await this.db.query<{ id: string }>(
      `insert into files (mime, name, size, state, created_by) values ($1, $2, $3, 'pending', $4) returning id`,
      [q.mime, q.name, size, s.user.id],
    );
    const id = rows[0]!.id;
    try {
      await this.storage.put(id, Readable.toWeb(req) as ReadableStream);
    } catch (e) {
      await this.db.query(`update files set state = 'error' where id = $1`, [id]);
      console.error('[archivos]', (e as Error).message);
      throw new HttpException('No se pudo guardar el archivo', 502);
    }
    await this.db.query(`update files set state = 'ready' where id = $1`, [id]);
    return { id, mime: q.mime, name: q.name, size, state: 'ready' };
  }

  @Get(':id')
  @Roles(...ROLES)
  async download(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request, @Res() res: Response) {
    const { rows } = await this.db.query<{ mime: string; name: string | null }>(
      `select f.mime, f.name from files f
        where f.id = $3 and f.state = 'ready' and (f.created_by = $2 or exists (
          select 1 from messages m join conversations c on c.id = m.conversation_id where m.file_id = f.id and ${VISIBLE})
          or ($1 and (exists (select 1 from creatives k where k.file_id = f.id)
               or exists (select 1 from action_proposals p where p.kind = 'pagina.publicar' and p.payload ->> 'fileId' = f.id::text))))`,
      [...viewerParams(s.user), id],
    );
    const file = rows[0];
    if (!file) throw new NotFoundException('Archivo no encontrado');

    const range = req.get('range');
    const source = await this.storage.get(id, range && /^bytes=\d*-\d*$/.test(range) ? range : undefined).catch(() => null);
    if (!source?.body) throw new HttpException('El almacén no está disponible', 502);

    const base = file.mime.split(';')[0]!.trim().toLowerCase();
    const inline = INLINE.includes(base) && req.query['download'] === undefined;
    res.status(source.status);
    for (const h of ['content-length', 'content-range', 'accept-ranges']) {
      const value = source.headers.get(h);
      if (value) res.set(h, value);
    }
    res.set({
      'Content-Type': inline ? base : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name ?? `archivo-${id.slice(0, 8)}`).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
      // Aunque se abra en su propia pestaña, no puede ejecutar nada ni tocar la sesión.
      'Content-Security-Policy': `default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox`,
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    // Si el navegador corta la descarga no hay nada que hacer.
    await pipeline(Readable.fromWeb(source.body as import('node:stream/web').ReadableStream), res).catch(() => {});
  }
}
