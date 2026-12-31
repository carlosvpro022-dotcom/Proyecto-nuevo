-- Fase 5: permisos y bajas, embudo, tareas, productos, ventas y borrado de datos personales.
set local search_path = nexus;

-- ─── Permisos y bajas ───────────────────────────────────────────────────────
-- Cada cambio es una fila nueva: la última manda y las anteriores son la prueba.

-- Cuándo se borraron los datos personales, a petición de la persona.
alter table contacts add column erased_at timestamptz;
alter table action_proposals add column erased_at timestamptz;

create table consents (
  id          bigint generated always as identity primary key,
  contact_id  uuid not null references contacts(id),
  channel     text not null check (channel in ('whatsapp', 'messenger')),
  granted     boolean not null,
  source      text not null check (source in ('equipo', 'mensaje', 'whatsapp')),   -- quién lo dijo: una persona del equipo, el cliente en el chat, o Meta
  evidence    text check (length(evidence) <= 500),
  recorded_by uuid references users(id),
  at          timestamptz not null default clock_timestamp(),
  check ((source = 'equipo') = (recorded_by is not null))
);
create index on consents (contact_id, channel, id desc);

-- Vale también lo que consta en las fichas unidas a esta.
create function latest_consent(contact uuid, ch text) returns consents
language sql stable set search_path = nexus, pg_temp as $$
  select x.* from consents x join contacts s on s.id = x.contact_id
   where (s.id = contact or s.merged_into = contact) and x.channel = ch order by x.id desc limit 1
$$;

-- Una plantilla es comercial salvo que Meta la tenga por aviso o por código de acceso.
create function is_commercial(message jsonb) returns boolean language sql immutable as $$
  select coalesce(message ->> 'type', '') = 'template' and coalesce(upper(message ->> 'category'), '') not in ('UTILITY', 'AUTHENTICATION')
$$;

create or replace function outgoing_obstacle(conv uuid, message jsonb, origin text) returns text
language sql stable set search_path = nexus, pg_temp as $$
  select case
    when k.erased_at is not null then 'erased'
    when k.is_blocked then 'blocked'
    when is_commercial(message) then (
      select case when l.granted then null when l.id is null then 'no_consent' else 'opted_out' end
        from (select (latest_consent(k.id, c.channel)).*) l)
    when c.channel = 'whatsapp' and message ->> 'type' is distinct from 'template'
         and (c.last_inbound_at is null or c.last_inbound_at <= now() - interval '24 hours') then 'window_whatsapp'
    when c.channel = 'messenger'
         and (c.last_inbound_at is null or c.last_inbound_at <= now() - case
               when origin = 'human' and (select messenger_human_agent from system_flags) then interval '7 days'
               else interval '24 hours' end) then 'window_messenger'
  end from conversations c join contacts k on k.id = c.contact_id where c.id = conv
$$;

create or replace function guard_destination() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
declare
  p action_proposals;
  obstacle text;
begin
  select x.* into p from approvals a join action_proposals x on x.id = a.proposal_id where a.id = new.approval_id;
  if p.kind in ('whatsapp.mensaje', 'messenger.mensaje') then
    if split_part(p.kind, '.', 1) is distinct from (select channel from conversations where id = p.conversation_id) then
      raise exception 'canal equivocado';
    end if;
    -- Una baja en curso termina antes de que se mire si se puede escribir, o espera a que esto acabe.
    perform 1 from contacts k join conversations c on c.contact_id = k.id where c.id = p.conversation_id for share of k;
    obstacle := outgoing_obstacle(p.conversation_id, p.payload -> 'message', p.origin);
  elsif p.kind like 'pagina.%' then
    obstacle := page_obstacle(p.id);
  end if;
  if obstacle is not null then
    raise exception 'destino no disponible: %', obstacle;
  end if;
  return new;
end $$;

-- ─── Embudo ─────────────────────────────────────────────────────────────────

create table pipeline_stages (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (length(name) between 1 and 40),
  position   integer not null,
  is_active  boolean not null default true,      -- las retiradas se conservan por el historial
  created_at timestamptz not null default now()
);
insert into pipeline_stages (name, position) values ('Nuevo', 0), ('Contactado', 1), ('Propuesta', 2), ('Negociación', 3);

create table opportunities (
  id              uuid primary key default gen_random_uuid(),
  contact_id      uuid not null references contacts(id),
  conversation_id uuid references conversations(id),
  title           text not null check (length(title) between 1 and 160),
  stage_id        uuid not null references pipeline_stages(id),
  state           text not null default 'open' check (state in ('open', 'won', 'lost')),
  value_minor     bigint check (value_minor >= 0),
  currency        char(3),
  source          text not null default 'desconocido' check (source in ('desconocido', 'directo', 'anuncio', 'publicacion', 'recomendacion', 'otro')),
  owner_id        uuid references users(id),
  notes           text check (length(notes) <= 4000),
  lost_reason     text check (length(lost_reason) <= 500),
  created_by      uuid not null references users(id),
  updated_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  check ((value_minor is null) = (currency is null)),
  check ((state = 'lost') = (lost_reason is not null))
);
create index on opportunities (state, stage_id);
create index on opportunities (contact_id);

create table opportunity_events (
  id             bigint generated always as identity primary key,
  opportunity_id uuid not null references opportunities(id),
  stage_id       uuid not null references pipeline_stages(id),
  state          text not null,
  by_user        uuid not null references users(id),
  at             timestamptz not null default clock_timestamp()
);
create index on opportunity_events (opportunity_id, id);

-- Lo apunta la base de datos: ningún cambio de etapa se queda sin fecha.
create function log_opportunity() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  if tg_op = 'INSERT' or (new.stage_id, new.state) is distinct from (old.stage_id, old.state) then
    insert into opportunity_events (opportunity_id, stage_id, state, by_user) values (new.id, new.stage_id, new.state, new.updated_by);
  end if;
  return null;
end $$;
create trigger log_opportunity after insert or update on opportunities for each row execute function log_opportunity();

create table tasks (
  id             uuid primary key default gen_random_uuid(),
  title          text not null check (length(title) between 1 and 200),
  contact_id     uuid references contacts(id),
  opportunity_id uuid references opportunities(id),
  assigned_to    uuid not null references users(id),
  due_at         timestamptz not null,
  done_at        timestamptz,
  done_by        uuid references users(id),
  created_by     uuid not null references users(id),
  created_at     timestamptz not null default now()
);
create index on tasks (assigned_to, due_at) where done_at is null;

-- ─── Productos y ventas ─────────────────────────────────────────────────────

create table products (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(name) between 1 and 160),
  sku         text unique check (length(sku) between 1 and 60),
  price_minor bigint not null check (price_minor >= 0),
  currency    char(3) not null,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now()
);

create table sales (
  id              uuid primary key,              -- lo genera la pantalla: repetir la petición no repite la venta
  contact_id      uuid not null references contacts(id),
  opportunity_id  uuid references opportunities(id),
  channel         text check (channel in ('whatsapp', 'messenger')),
  source          text not null check (source in ('desconocido', 'directo', 'anuncio', 'publicacion', 'recomendacion', 'otro')),
  total_minor     bigint not null check (total_minor >= 0),
  currency        char(3) not null,
  seller_id       uuid not null references users(id),
  sold_at         timestamptz not null,
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  cancelled_at    timestamptz,
  cancelled_by    uuid references users(id),
  cancel_reason   text check (length(cancel_reason) <= 500),
  check ((cancelled_at is null) = (cancelled_by is null) and (cancelled_at is null) = (cancel_reason is null))
);
create index on sales (sold_at desc);
create index on sales (contact_id);

-- Nombre y precio se copian: cambiar el catálogo no cambia lo ya vendido.
create table sale_items (
  id               uuid primary key default gen_random_uuid(),
  sale_id          uuid not null references sales(id),
  product_id       uuid references products(id),
  name             text not null check (length(name) between 1 and 160),
  quantity         integer not null check (quantity > 0),
  unit_price_minor bigint not null check (unit_price_minor >= 0)
);
create index on sale_items (sale_id);

create function check_sale_total() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
declare
  sale uuid := case tg_table_name when 'sales' then new.id else (to_jsonb(new) ->> 'sale_id')::uuid end;
begin
  if (select total_minor from sales where id = sale)
     is distinct from (select sum(quantity * unit_price_minor) from sale_items where sale_id = sale) then
    raise exception 'el importe de la venta no es la suma de sus productos';
  end if;
  return null;
end $$;
create constraint trigger check_sale_total after insert on sales
  deferrable initially deferred for each row execute function check_sale_total();
create constraint trigger check_sale_total after insert on sale_items
  deferrable initially deferred for each row execute function check_sale_total();

create function announce_crm() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  perform pg_notify('nexus', 'crm');
  return null;
end $$;
create trigger announce after insert or update on opportunities for each statement execute function announce_crm();
create trigger announce after insert or update on tasks for each statement execute function announce_crm();
create trigger announce after insert or update on sales for each statement execute function announce_crm();
create trigger announce after insert or update on pipeline_stages for each statement execute function announce_crm();

-- ─── Borrado de datos personales ────────────────────────────────────────────

alter table files drop constraint files_state_check;
alter table files add constraint files_state_check check (state in ('pending', 'ready', 'error', 'erasing', 'erased'));

-- Se añade una única excepción a la inmutabilidad: vaciar el contenido de una
-- propuesta ya cerrada. La huella de lo aprobado y quién lo aprobó se conservan.
create or replace function guard_proposal() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.state not in ('draft', 'pending') or new.erased_at is not null then
      raise exception 'una propuesta nace como borrador o pendiente';
    end if;
  elsif new.erased_at is distinct from old.erased_at then
    if old.erased_at is not null or old.state in ('draft', 'pending', 'approved', 'executing', 'unknown') then
      raise exception 'solo se vacía una propuesta cerrada';
    end if;
    new := old;
    new.erased_at := now();
    new.summary := 'Borrado a petición';
    new.payload := jsonb_build_object('conversationId', old.payload -> 'conversationId');
    return new;
  else
    if old.state <> 'draft' and
       (new.kind, new.origin, new.summary, new.payload, new.max_spend_minor, new.currency, new.created_by, new.expires_at)
       is distinct from
       (old.kind, old.origin, old.summary, old.payload, old.max_spend_minor, old.currency, old.created_by, old.expires_at) then
      raise exception 'propuesta inmutable: crea una nueva';
    end if;

    if new.state <> old.state then
      if not (old.state, new.state) in (
        ('draft', 'pending'), ('draft', 'cancelled'),
        ('pending', 'approved'), ('pending', 'rejected'), ('pending', 'expired'), ('pending', 'cancelled'),
        ('approved', 'executing'), ('approved', 'expired'), ('approved', 'cancelled'),
        ('executing', 'executed'), ('executing', 'failed'), ('executing', 'unknown'),
        ('unknown', 'executed'), ('unknown', 'failed')) then
        raise exception 'transición no permitida: % -> %', old.state, new.state;
      end if;

      if new.state = 'approved' and not exists (
        select 1 from approvals a
         where a.proposal_id = old.id and a.approved_hash = old.payload_hash and old.expires_at > now()) then
        raise exception 'no hay aprobación válida';
      end if;

      if new.state = 'executing' and not exists (
        select 1 from outbound_executions e join approvals a on a.id = e.approval_id
         where a.proposal_id = old.id) then
        raise exception 'no hay ejecución autorizada';
      end if;
    end if;
  end if;

  if new.erased_at is null then new.payload_hash := proposal_hash(new); end if;
  new.updated_at := now();
  return new;
end $$;

-- La aplicación no puede borrar filas: solo puede pedir esto, que borra a una
-- persona entera. Devuelve los adjuntos que hay que eliminar del almacén.
-- Quedan, sin nada que la identifique: importes de ventas, etapas y el rastro de aprobación.
create function erase_contact(contact uuid) returns setof uuid
language plpgsql security definer set search_path = nexus, pg_temp as $$
declare
  people uuid[];
  convs uuid[];
  ids text[];
  attached uuid[];
begin
  select array_agg(id) into people from contacts where (id = contact and merged_into is null) or merged_into = contact;
  if people is null then return; end if;
  select coalesce(array_agg(id), '{}') into convs from conversations where contact_id = any(people);

  update action_proposals set state = 'cancelled', cancel_reason = 'Datos borrados a petición'
   where conversation_id = any(convs) and state in ('draft', 'pending', 'approved');
  if exists (select 1 from action_proposals where conversation_id = any(convs) and state in ('executing', 'unknown')) then
    raise exception 'hay un envío sin terminar' using errcode = 'NX001';
  end if;

  select coalesce(array_agg(value), '{}') into ids from contact_identities where contact_id = any(people) and length(value) >= 6;
  update webhook_events w set body = null
   where w.body is not null and w.processed_at is not null
     and exists (select 1 from unnest(ids) v where position(v in w.body::text) > 0);

  select coalesce(array_agg(f.id), '{}') into attached from files f
   where f.id in (select file_id from messages where conversation_id = any(convs) and file_id is not null
                  union select (payload -> 'message' ->> 'fileId')::uuid from action_proposals where conversation_id = any(convs))
     -- Un archivo reenviado a otra persona sigue siendo de la otra conversación.
     and not exists (select 1 from messages m where m.file_id = f.id and m.conversation_id <> all(convs))
     and not exists (select 1 from action_proposals p where p.kind = 'pagina.publicar' and p.payload ->> 'fileId' = f.id::text);

  delete from message_status_events e using messages m where m.conversation_id = any(convs) and e.external_id = m.external_id;
  delete from messages where conversation_id = any(convs);
  update files set state = 'erasing', name = null, external_id = null, source_url = null, sha256 = null where id = any(attached);
  update outbound_executions e set external_id = null, error = null
    from approvals a join action_proposals p on p.id = a.proposal_id
   where e.approval_id = a.id and p.conversation_id = any(convs);
  update action_proposals set erased_at = now() where conversation_id = any(convs) and erased_at is null;
  update action_proposals set cancel_reason = null where conversation_id = any(convs) and cancel_reason is not null;

  delete from contact_identities where contact_id = any(people);
  delete from contact_labels where contact_id = any(people);
  delete from rule_firings where contact_id = any(people);
  delete from contact_merges where from_contact = any(people) or into_contact = any(people);
  update consents set evidence = null where contact_id = any(people);
  update conversations set unread_count = 0, is_archived = true, is_pinned = false where id = any(convs);
  update opportunities set title = 'Contacto borrado', notes = null,
         lost_reason = case when state = 'lost' then 'Borrado a petición' end where contact_id = any(people);
  update sales set cancel_reason = 'Borrado a petición' where contact_id = any(people) and cancelled_at is not null;
  delete from tasks where contact_id = any(people)
      or opportunity_id in (select id from opportunities where contact_id = any(people));
  update contacts set name = null, profile_name = null, notes = null, is_blocked = false, erased_at = now() where id = any(people);
  return query select unnest(attached);
end $$;
revoke execute on function erase_contact(uuid) from public;
grant execute on function erase_contact(uuid) to nexus_app;

-- ─── Permisos ───────────────────────────────────────────────────────────────

grant select on consents, pipeline_stages, opportunities, opportunity_events, tasks, products, sales, sale_items to nexus_app;
grant insert on consents, opportunity_events, sales, sale_items to nexus_app;
grant insert, update on pipeline_stages, opportunities, tasks, products to nexus_app;
-- Una venta no se corrige: se anula, con motivo, y se registra otra.
grant update (contact_id, cancelled_at, cancelled_by, cancel_reason) on sales to nexus_app;
