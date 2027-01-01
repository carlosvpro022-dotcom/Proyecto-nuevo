import { Inject, Injectable } from '@nestjs/common';
import type { LookupInput, Targeting } from '@nexus/contracts';
import { Db } from '../../common/db.js';
import { GraphReader } from '../meta/graph.reader.js';
import { targetingFor } from './ads.mapping.js';

/** Preguntas a Meta para definir un público. Solo lee. Un fallo es una respuesta: se enseña y no se reintenta. */
@Injectable()
export class LookupsRunner {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(GraphReader) private readonly graph: GraphReader,
  ) {}

  async run(id: string): Promise<void> {
    const country = (await this.db.query<{ country: string | null }>('select country from business_profile')).rows[0]?.country ?? '';
    const lookup = (await this.db.query<LookupInput>('select kind, query from meta_lookups where id = $1', [id])).rows[0];
    if (lookup) {
      const answer = await this.search(lookup, country).then((result) => ({ result, error: null }), (e: Error) => ({ result: null, error: e.message.slice(0, 300) }));
      await this.db.query('update meta_lookups set result = $2, error = $3 where id = $1', [id, answer.result && JSON.stringify(answer.result), answer.error]);
      return;
    }
    const audience = (await this.db.query<{ targeting: Targeting }>('select targeting from audiences where id = $1', [id])).rows[0];
    if (!audience) return;
    const reach = await this.reach(audience.targeting, country).catch((e: Error) => ({ error: e.message.slice(0, 300) }));
    await this.db.query('update audiences set reach = $2 where id = $1 and targeting = $3', [id, { ...reach, at: new Date().toISOString() }, audience.targeting]);
  }

  private async search({ kind, query }: LookupInput, country: string) {
    const { data = [] } = await this.graph.get<{ data?: Array<{ key?: string | number; id?: string | number; name?: string; region?: string }> }>('ads', 'search', {
      q: query, limit: '15',
      ...(kind === 'interes' ? { type: 'adinterest' } : { type: 'adgeolocation', location_types: JSON.stringify([kind === 'ciudad' ? 'city' : 'region']), country_code: country }),
    });
    return data.filter((d) => d.name).map((d) => ({ key: String(d.key ?? d.id), name: kind === 'ciudad' && d.region ? `${d.name}, ${d.region}` : d.name! }));
  }

  private async reach(t: Targeting, country: string) {
    const account = this.graph.config.ads?.account;
    if (!account) throw new Error('La cuenta publicitaria no está conectada');
    const { data } = await this.graph.get<{ data?: { users_lower_bound?: number; users_upper_bound?: number } }>('ads', `${account}/reachestimate`, {
      targeting_spec: JSON.stringify(targetingFor(t, country, ['feed'])),
    });
    if (!data?.users_lower_bound || data.users_lower_bound < 0) throw new Error('Meta no da una estimación para este público');
    return { from: data.users_lower_bound, to: data.users_upper_bound ?? data.users_lower_bound };
  }
}
