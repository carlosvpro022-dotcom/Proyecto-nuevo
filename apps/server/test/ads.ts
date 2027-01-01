// La cuenta publicitaria de mentira: guarda lo que se crea y lo devuelve como la Marketing API.
import type http from 'node:http';

export interface AdCall {
  method: string;
  path: string;
  body: any;
}
interface Stored {
  id: string;
  kind: 'campaigns' | 'adsets' | 'ads' | 'adcreatives';
  [field: string]: any;
}
interface Spend {
  ad_id: string;
  campaign_id: string;
  date_start: string;
  spend: string;
  ad_name?: string;
  campaign_name?: string;
  impressions?: string;
  clicks?: string;
  chats?: number;
}
export const ACCOUNT = 'act_555';
export const ZONE = 'America/Bogota';
export const today = (ago = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date(Date.now() - ago * 86_400_000));

export class FakeAds {
  readonly items = new Map<string, Stored>();
  /** Todo lo que se ha escrito en la cuenta. */
  readonly calls: AdCall[] = [];
  account = { name: 'Cuenta de prueba', currency: 'COP', timezone_name: ZONE, account_status: 1 };
  spend: Spend[] = [];
  /** Decide cada escritura. Sin definir, acepta. Devolver falso es que ya contestó. */
  behaviour: ((call: AdCall, res: http.ServerResponse, apply: () => object) => boolean | Promise<boolean>) | undefined;
  private next = 9_000_000_000;

  of = (kind: Stored['kind']) => [...this.items.values()].filter((i) => i.kind === kind);
  named = (kind: Stored['kind'], name: string) => this.of(kind).find((i) => i['name'].startsWith(`${name} · `))!;

  /** Contesta si la petición es de la cuenta publicitaria. */
  async handle(method: string, path: string, query: URLSearchParams, body: any, res: http.ServerResponse): Promise<boolean> {
    const reply = (status: number, data: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    const fail = (message: string) => reply(400, { error: { message, code: 100 } });
    const [, first = '', edge] = path.split('/');
    const item = this.items.get(first);
    if (path === '/search') {
      const all = query.get('type') === 'adinterest'
        ? [{ id: '6003', name: 'Motocicletas' }]
        : [{ key: '502', name: 'Medellín', region: 'Antioquia', country_code: 'CO' }, { key: '77', name: 'Antioquia', country_code: 'CO' }].filter((p) => ('region' in p) === query.get('location_types')!.includes('city'));
      reply(200, { data: all.filter((p) => p.name.toLowerCase().includes(query.get('q')!.toLowerCase())) });
      return true;
    }
    if (first !== ACCOUNT && !item) return false;

    if (method === 'GET') {
      if (item && edge === 'previews') reply(200, { data: [{ body: `<iframe src="https://www.facebook.com/ads/api/preview_iframe.php?d=${first}&amp;t=x" width="320"></iframe>` }] });
      else if (item) reply(200, this.view(item));
      else if (!edge) reply(200, this.account);
      else if (edge === 'campaigns') reply(200, { data: this.of('campaigns').filter((c) => !['DELETED', 'ARCHIVED'].includes(c['status'])).map((c) => this.view(c)) });
      else if (edge === 'reachestimate') {
        const t = JSON.parse(query.get('targeting_spec')!);
        if (!t.publisher_platforms) fail('Faltan las ubicaciones');
        else reply(200, { data: { users_lower_bound: 120000, users_upper_bound: 180000, estimate_ready: true } });
      } else if (edge === 'insights') {
        const { since, until } = JSON.parse(query.get('time_range')!);
        const rows = this.spend.filter((s) => s.date_start >= since && s.date_start <= until);
        if (query.get('level') === 'ad') {
          reply(200, { data: rows.map(({ chats, ...r }) => ({ ...r, actions: chats ? [{ action_type: 'onsite_conversion.messaging_conversation_started_7d', value: String(chats) }] : [] })) });
        } else {
          const days = new Map<string, number>();
          for (const r of rows) days.set(r.date_start, (days.get(r.date_start) ?? 0) + Number(r.spend));
          reply(200, { data: [...days].map(([date_start, n]) => ({ date_start, spend: n.toFixed(2) })) });
        }
      } else return false;
      return true;
    }

    const call = { method, path, body };
    this.calls.push(call);
    const apply = (): object => {
      if (method === 'DELETE') {
        item!['status'] = 'DELETED';
        return { success: true };
      }
      if (item) {
        Object.assign(item, body);
        return { success: true };
      }
      if (edge === 'adimages') return { images: { bytes: { hash: `foto-${body.bytes.length}` } } };
      const id = String(++this.next);
      this.items.set(id, { ...body, id, kind: edge as Stored['kind'] });
      return { id };
    };
    if (this.behaviour && !(await this.behaviour(call, res, apply))) return true;
    const wrong = method === 'POST' && !item ? this.problem(edge!, body) : null;
    if (wrong) fail(wrong);
    else reply(200, apply());
    return true;
  }

  /** Lo que la documentación de Meta exige y es fácil olvidar. */
  private problem(edge: string, b: any): string | null {
    if (edge === 'campaigns') return !b.special_ad_categories?.length ? 'Falta special_ad_categories' : !b.status ? 'Falta status' : null;
    if (edge === 'adsets') {
      if (b.lifetime_budget && !b.end_time) return 'Un presupuesto total necesita fecha de fin';
      if (b.targeting?.targeting_automation?.advantage_audience === undefined) return 'Falta advantage_audience';
      if (!b.targeting.geo_locations) return 'Falta el país';
      if (b.destination_type && !b.promoted_object?.page_id) return 'Falta la página';
      return null;
    }
    if (edge === 'ads') return b.creative?.creative_id && this.items.has(b.creative.creative_id) ? null : 'Falta la creatividad';
    return null;
  }

  private view(c: Stored) {
    const { kind, ...fields } = c;
    if (kind !== 'campaigns') return fields;
    const sets = this.of('adsets').filter((s) => s['campaign_id'] === c.id);
    return {
      ...fields,
      ...(sets.length ? { adsets: { data: sets.map((s) => ({ ...s, lifetime_budget: String(s['lifetime_budget']), start_time: s['start_time'] ?? '2027-01-01T08:00:00-0500' })) } } : {}),
      ads: {
        data: this.of('ads').filter((a) => sets.some((s) => s.id === a['adset_id'])).map((a) => ({
          ...a, creative: { id: a['creative'].creative_id }, effective_status: a['review'] ?? (c['status'] === 'PAUSED' ? 'CAMPAIGN_PAUSED' : 'ACTIVE'),
        })),
      },
    };
  }
}
