import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { Db } from '../../common/db.js';
import { GraphReader } from '../meta/graph.reader.js';
import { StorageClient } from './storage.client.js';

/** Trae a nuestro almacén los adjuntos que envían los clientes: Meta los borra a los días. */
@Injectable()
export class DownloadService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(GraphReader) private readonly graph: GraphReader,
    @Inject(StorageClient) private readonly storage: StorageClient,
  ) {}

  async run(fileId: string): Promise<void> {
    const { rows } = await this.db.query<{ external_id: string | null; source_url: string | null }>(
      `select external_id, source_url from files where id = $1 and state = 'pending'`,
      [fileId],
    );
    const file = rows[0];
    if (!file) return;
    const { bytes, mime } = file.source_url
      ? await this.graph.downloadUrl(file.source_url)
      : await this.graph.download(file.external_id ?? '');
    await this.storage.put(fileId, bytes);
    const saved = await this.db.query(`update files set state = 'ready', mime = $2, size = $3, sha256 = $4, source_url = null where id = $1 and state = 'pending'`, [
      fileId,
      mime,
      bytes.length,
      createHash('sha256').update(bytes).digest('hex'),
    ]);
    // Se borraron los datos de la persona mientras se descargaba.
    if (!saved.rowCount) await this.storage.remove(fileId);
  }

  async giveUp(fileId: string): Promise<void> {
    await this.db.query(`update files set state = 'error' where id = $1 and state = 'pending'`, [fileId]);
  }
}
