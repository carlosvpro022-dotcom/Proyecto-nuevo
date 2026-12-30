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
    const { rows } = await this.db.query<{ external_id: string }>(
      `select external_id from files where id = $1 and state = 'pending' and external_id is not null`,
      [fileId],
    );
    if (!rows[0]) return;
    const { bytes, mime } = await this.graph.download(rows[0].external_id);
    await this.storage.put(fileId, bytes);
    await this.db.query(`update files set state = 'ready', mime = $2, size = $3, sha256 = $4 where id = $1`, [
      fileId,
      mime,
      bytes.length,
      createHash('sha256').update(bytes).digest('hex'),
    ]);
  }

  async giveUp(fileId: string): Promise<void> {
    await this.db.query(`update files set state = 'error' where id = $1 and state = 'pending'`, [fileId]);
  }
}
