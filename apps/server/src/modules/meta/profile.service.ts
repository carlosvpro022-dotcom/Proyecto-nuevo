import { Inject, Injectable } from '@nestjs/common';
import { Db } from '../../common/db.js';
import { GraphReader } from './graph.reader.js';

/** Messenger no dice en el aviso cómo se llama quien escribe: hay que preguntarlo. */
@Injectable()
export class ProfileService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(GraphReader) private readonly graph: GraphReader,
  ) {}

  async run(contactId: string): Promise<void> {
    const { rows } = await this.db.query<{ value: string }>(
      `select i.value from contact_identities i join contacts k on k.id = i.contact_id
        where k.id = $1 and k.profile_name is null and i.channel = 'messenger'`,
      [contactId],
    );
    if (!rows[0]) return;
    // Meta no siempre lo da. Se vuelve a intentar con el siguiente mensaje de la persona.
    const p = await this.graph
      .get<{ first_name?: string; last_name?: string }>('page', encodeURIComponent(rows[0].value), { fields: 'first_name,last_name' })
      .catch(() => ({ first_name: '', last_name: '' }));
    const name = [p.first_name, p.last_name].filter(Boolean).join(' ').slice(0, 200);
    if (name) await this.db.query('update contacts set profile_name = $2 where id = $1 and profile_name is null', [contactId, name]);
  }
}
