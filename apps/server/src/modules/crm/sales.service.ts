import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { OwnProduct, productInput, Sale, SaleInput, Source, User } from '@nexus/contracts';
import type { z } from 'zod';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService } from '../audit/audit.service.js';
import { viewerParams } from '../conversations/access.js';
import { ContactsService } from '../conversations/contacts.service.js';
import type { PersonActor } from '../conversations/conversations.service.js';
import { OpportunitiesService } from './opportunities.service.js';
import { assertActive, businessCurrency, CURRENT, CURRENT_NAME } from './shared.js';

const PRODUCT = `id, name, sku, price_minor "priceMinor", currency, is_active "isActive"`;
/** Un asesor ve las ventas que hizo. Usa $1 y $2. */
const SELECT = `
  select s.id, jsonb_build_object('id', k.id, 'name', case when k.erased_at is null then ${CURRENT_NAME} else 'Contacto borrado' end) contact,
         s.opportunity_id "opportunityId", s.channel, s.source, s.total_minor "totalMinor", s.currency,
         jsonb_build_object('id', u.id, 'name', u.name) seller, s.sold_at "soldAt",
         (select jsonb_agg(jsonb_build_object('name', i.name, 'quantity', i.quantity, 'unitPriceMinor', i.unit_price_minor) order by i.name)
            from sale_items i where i.sale_id = s.id) items,
         case when s.cancelled_at is null then null
              else jsonb_build_object('at', s.cancelled_at, 'byName', (select name from users where id = s.cancelled_by), 'reason', s.cancel_reason) end cancelled
    from sales s ${CURRENT('s')} join users u on u.id = s.seller_id
   where ($1::boolean or s.seller_id = $2::uuid)`;

@Injectable()
export class SalesService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(OpportunitiesService) private readonly opportunities: OpportunitiesService,
  ) {}

  async products(): Promise<OwnProduct[]> {
    return (await this.db.query<OwnProduct>(`select ${PRODUCT} from products order by is_active desc, lower(name)`)).rows;
  }

  /** Sin `id`, lo crea. El precio queda en la moneda del negocio. */
  async saveProduct(actor: PersonActor, p: z.infer<typeof productInput>, id?: string): Promise<OwnProduct> {
    return this.db.tx(async (q) => {
      const values = [p.name, p.sku, p.priceMinor, await businessCurrency(q), p.isActive];
      const { rows } = await q
        .query<OwnProduct>(
          id
            ? `update products set name = $1, sku = $2, price_minor = $3, currency = $4, is_active = $5 where id = $6 returning ${PRODUCT}`
            : `insert into products (name, sku, price_minor, currency, is_active) values ($1, $2, $3, $4, $5) returning ${PRODUCT}`,
          id ? [...values, id] : values,
        )
        .catch((e: Error & { code?: string }) => {
          if (e.code === '23505') throw new ConflictException('Ya hay un producto con esa referencia');
          throw e;
        });
      if (!rows[0]) throw new NotFoundException('Producto no encontrado');
      await this.audit.record(q, actor, id ? 'producto.modificado' : 'producto.creado', { entity: 'product', id: rows[0].id }, { ...p });
      return rows[0];
    });
  }

  async list(viewer: User, { from, to }: { from?: string | undefined; to?: string | undefined } = {}): Promise<Sale[]> {
    const { rows } = await this.db.query<Sale>(
      `${SELECT} and ($3::date is null or (s.sold_at at time zone ad_time_zone())::date between $3 and $4) order by s.sold_at desc limit ${from ? 5000 : 300}`,
      [...viewerParams(viewer), from ?? null, to ?? null],
    );
    return rows;
  }

  async create(actor: PersonActor, v: SaleInput): Promise<Sale> {
    return this.db.tx(async (q) => {
      // Doble clic o reintento de red: la venta ya está registrada.
      const known = await q.query<{ created_by: string }>('select created_by from sales where id = $1', [v.id]);
      if (known.rows[0]) return this.known(q, actor, v.id, known.rows[0].created_by);

      const agent = actor.user.role === 'asesor';
      if (agent && v.sellerId && v.sellerId !== actor.id) throw new ForbiddenException('Solo puedes registrar tus ventas');
      const o = v.opportunityId ? await this.opportunities.lock(q, actor.user, v.opportunityId) : null;
      if (o && o.state !== 'open') {
        const { rows } = await q.query<{ created_by: string }>('select created_by from sales where id = $1', [v.id]);
        if (rows[0]) return this.known(q, actor, v.id, rows[0].created_by);
        throw new ConflictException('La oportunidad ya está cerrada');
      }
      const contactId = o?.contact_id ?? (await this.contacts.find(q, actor.user, v.contactId!)).id;
      const seller = v.sellerId ?? (agent ? actor.id : (o?.owner_id ?? actor.id));
      if (seller !== actor.id) await assertActive(q, seller);
      const currency = await businessCurrency(q);
      if (currency !== v.currency) throw new ConflictException('La moneda del negocio cambió. Revisa los importes');
      const soldAt = v.soldAt ? new Date(v.soldAt) : new Date();
      if (soldAt.getTime() > Date.now() + 60_000) throw new BadRequestException('La fecha de la venta no puede ser futura');
      const items = await this.items(q, v, currency);
      const source: Source = v.source ?? o?.source ?? 'desconocido';

      const { rowCount } = await q.query(
        `insert into sales (id, contact_id, opportunity_id, channel, source, total_minor, currency, seller_id, sold_at, created_by)
         values ($1, $2, $3, coalesce((select c.channel from opportunities o join conversations c on c.id = o.conversation_id where o.id = $3),
                                      (select min(channel) from conversations where contact_id = $2 having count(*) = 1)),
                 $4, $5, $6, $7, $8, $9) on conflict (id) do nothing`,
        [v.id, contactId, v.opportunityId ?? null, source, items.reduce((s, i) => s + i.quantity * i.unitPriceMinor, 0), currency, seller, soldAt, actor.id],
      );
      if (!rowCount) {
        const { rows } = await q.query<{ created_by: string }>('select created_by from sales where id = $1', [v.id]);
        return this.known(q, actor, v.id, rows[0]!.created_by);
      }
      for (const i of items) {
        await q.query('insert into sale_items (sale_id, product_id, name, quantity, unit_price_minor) values ($1, $2, $3, $4, $5)', [
          v.id, i.productId ?? null, i.name, i.quantity, i.unitPriceMinor,
        ]);
      }
      if (v.opportunityId) {
        await q.query(`update opportunities set state = 'won', source = $2, updated_by = $3 where id = $1`, [v.opportunityId, source, actor.id]);
      }
      await this.audit.record(q, actor, 'venta.registrada', { entity: 'sale', id: v.id }, { opportunityId: v.opportunityId ?? null });
      return this.find(q, v.id);
    });
  }

  /** No se borra ni se corrige: queda anulada, con motivo. La oportunidad vuelve a estar abierta. */
  async cancel(actor: PersonActor, id: string, reason: string): Promise<Sale> {
    return this.db.tx(async (q) => {
      // Primero la oportunidad y luego la venta, como al registrarla.
      const linked = await q.query<{ opportunity_id: string | null }>('select opportunity_id from sales where id = $1', [id]);
      if (!linked.rows[0]) throw new NotFoundException('Venta no encontrada');
      const opportunityId = linked.rows[0].opportunity_id;
      const won = opportunityId
        ? await q.query(
            `select 1 from opportunities o join contacts k on k.id = o.contact_id
              where o.id = $1 and o.state = 'won' and k.erased_at is null for update of o`,
            [opportunityId],
          )
        : null;
      const { rowCount } = await q.query(
        'update sales set cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 where id = $1 and cancelled_at is null',
        [id, actor.id, reason],
      );
      if (!rowCount) throw new ConflictException('La venta ya estaba anulada');
      await this.audit.record(q, actor, 'venta.anulada', { entity: 'sale', id });
      if (won?.rowCount) await this.opportunities.open(q, actor, opportunityId!);
      return this.find(q, id);
    });
  }

  /** De un producto del catálogo se toma el nombre; el precio puede haberse acordado otro. */
  private async items(q: Queryable, v: SaleInput, currency: string) {
    const ids = v.items.flatMap((i) => (i.productId ? [i.productId] : []));
    const { rows } = await q.query<OwnProduct>(`select ${PRODUCT} from products where id = any($1)`, [ids]);
    return v.items.map((i) => {
      if (!i.productId) return i;
      const p = rows.find((r) => r.id === i.productId);
      if (!p?.isActive || p.currency !== currency) throw new ConflictException(`«${i.name}» ya no está disponible en el catálogo`);
      return { ...i, name: p.name };
    });
  }

  private known(q: Queryable, actor: PersonActor, id: string, createdBy: string): Promise<Sale> {
    if (createdBy !== actor.id) throw new ConflictException('Identificador ya usado');
    return this.find(q, id);
  }

  private async find(q: Queryable, id: string): Promise<Sale> {
    return (await q.query<Sale>(`${SELECT} and s.id = $3`, [true, null, id])).rows[0]!;
  }
}
