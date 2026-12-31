import { Inject, Injectable } from '@nestjs/common';
import { Db } from '../../common/db.js';
import { StorageClient } from './storage.client.js';

/** Elimina del almacén los adjuntos de una persona cuyos datos se borraron. */
@Injectable()
export class EraseService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(StorageClient) private readonly storage: StorageClient,
  ) {}

  async run(fileId: string): Promise<void> {
    const { rowCount } = await this.db.query(`select 1 from files where id = $1 and state = 'erasing'`, [fileId]);
    if (!rowCount) return;
    await this.storage.remove(fileId);
    await this.db.query(`update files set state = 'erased', size = null where id = $1`, [fileId]);
  }
}
