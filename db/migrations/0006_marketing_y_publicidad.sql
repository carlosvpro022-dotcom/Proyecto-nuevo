-- Fase 7: estrategia, públicos, creatividades, campañas, resultados, atribución y envíos a varios.
set local search_path = nexus, pg_temp;

-- ─── Topes de publicidad ────────────────────────────────────────────────────
-- Mientras falte alguno de los tres no se crea ni se activa ninguna campaña.

alter table spend_limits drop constraint spend_limits_scope_check;
alter table spend_limits add constraint spend_limits_scope_check check (scope in ('ia', 'anuncios'));
alter table spend_limits
  add column daily_minor bigint check (daily_minor > 0),
  add column campaign_minor bigint check (campaign_minor > 0);

-- ─── Estrategia, públicos y creatividades ───────────────────────────────────

create table strategies (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(name) between 1 and 120),
  body        jsonb not null,                       -- objetivo, público, mensaje, oferta, presupuesto y métrica
  sources     jsonb not null default '[]',          -- en qué se basa, si la preparó la IA
  version     integer not null default 1,
  updated_by  uuid not null references users(id),
  updated_at  timestamptz not null default now(),
  created_at  timestamptz not null default now()
);
create table strategy_versions (
  strategy_id uuid not null references strategies(id),
  version     integer not null,
  name        text not null,
  body        jsonb not null,
  by_user     uuid not null references users(id),
  at          timestamptz not null default now(),
  primary key (strategy_id, version)
);
create function log_strategy() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  insert into strategy_versions (strategy_id, version, name, body, by_user) values (new.id, new.version, new.name, new.body, new.updated_by);
  return null;
end $$;
create trigger log_strategy after insert or update on strategies for each row execute function log_strategy();

create table audiences (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(name) between 1 and 120),
  targeting   jsonb not null,
  reach       jsonb,                                -- estimación de Meta: desde, hasta, cuándo o por qué no
  is_active   boolean not null default true,
  created_by  uuid not null references users(id),
  created_at  timestamptz not null default now()
);

create table creatives (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(name) between 1 and 120),
  headline    text not null check (length(headline) between 1 and 40),
  body        text not null check (length(body) between 1 and 500),
  description text check (length(description) <= 60),
  file_id     uuid not null references files(id),
  is_active   boolean not null default true,
  created_by  uuid not null references users(id),
  created_at  timestamptz not null default now()
);

-- Ciudades, regiones e intereses que se le preguntan a Meta. Pregunta la API y contesta el worker.
create table meta_lookups (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('region', 'ciudad', 'interes')),
  query       text not null check (length(query) between 2 and 80),
  result      jsonb,
  error       text,
  created_at  timestamptz not null default now()
);

-- ─── Campañas ───────────────────────────────────────────────────────────────
-- Una campaña tiene un público, un presupuesto total y de uno a cinco anuncios.
-- El presupuesto es siempre total y con fecha de fin: es lo máximo que Meta puede gastar.

-- Solo ubicaciones dentro de Facebook. Cualquier otra se rechaza, venga de donde venga.
create function placements_ok(p text[]) returns boolean language sql immutable as $$
  select coalesce('feed' = any(p) and p <@ array['feed', 'facebook_reels', 'story', 'marketplace', 'search', 'profile_feed'], false)
$$;

create table ad_campaigns (
  id                uuid primary key default gen_random_uuid(),
  name              text not null check (length(name) between 1 and 120),
  strategy_id       uuid references strategies(id),
  audience_id       uuid not null references audiences(id),
  destination       text not null check (destination in ('whatsapp', 'messenger')),
  is_financial      boolean not null default true,        -- categoría especial de Meta para productos financieros
  placements        text[] not null check (placements_ok(placements)),
  budget_minor      bigint not null check (budget_minor > 0),
  currency          char(3) not null,
  starts_at         timestamptz not null,
  ends_at           timestamptz not null check (ends_at > starts_at),
  state             text not null default 'draft' check (state in ('draft', 'proposed', 'paused', 'active', 'gone')),
  external_id       text unique,
  adset_external_id text unique,
  expected          jsonb,                                -- cómo debe estar en Meta
  observed          jsonb,                                -- cómo está
  drift             jsonb not null default '[]',          -- en qué no coinciden
  observed_at       timestamptz,
  paused_at         timestamptz,
  last_error        text,
  created_by        uuid not null references users(id),
  created_at        timestamptz not null default now(),
  changed_at        timestamptz not null default now(),
  check (external_id is not null or state in ('draft', 'proposed', 'paused'))
);
create table ads (
  id           uuid primary key default gen_random_uuid(),
  campaign_id  uuid not null references ad_campaigns(id) on delete cascade,
  creative_id  uuid not null references creatives(id),
  position     integer not null,
  external_id  text unique,
  review       text,                                      -- estado efectivo según Meta
  preview_url  text,                                      -- el anuncio tal como lo pinta Meta
  unique (campaign_id, creative_id)
);

create function guard_campaign_delete() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  if old.state <> 'draft' or old.external_id is not null then raise exception 'solo se borra un borrador'; end if;
  return old;
end $$;
create trigger guard_campaign_delete before delete on ad_campaigns for each row execute function guard_campaign_delete();

create table ad_insights_daily (
  ad_external_id       text not null,
  campaign_external_id text not null,
  day                  date not null,                     -- en la zona horaria de la cuenta publicitaria
  ad_name              text,
  campaign_name        text,
  spend_minor          bigint not null check (spend_minor >= 0),
  impressions          bigint not null default 0,
  reach                bigint not null default 0,
  clicks               bigint not null default 0,
  conversations        bigint not null default 0,
  updated_at           timestamptz not null default now(),
  primary key (ad_external_id, day)
);
create index on ad_insights_daily (day);
create index on ad_insights_daily (campaign_external_id, day);

-- El total de la cuenta, leído aparte: es lo que enseña el administrador de anuncios.
create table ad_account_daily (
  day          date primary key,
  spend_minor  bigint not null check (spend_minor >= 0),
  updated_at   timestamptz not null default now()
);

create function ad_time_zone() returns text language sql stable set search_path = nexus, pg_temp as $$
  select coalesce((select data ->> 'timeZone' from meta_cache where key = 'ads'), (select time_zone from business_profile), 'UTC')
$$;

-- Lo que ya puede gastarse: cada campaña viva cuenta por todo su presupuesto, y la
-- que se pasa como argumento, como si ya estuviera en marcha. Una recién pausada
-- sigue contando un día, y una terminada tres, porque Meta informa con retraso.
create function ad_commitments(extra uuid, extra_budget bigint, extra_starts timestamptz, extra_ends timestamptz)
returns table (ext text, budget bigint, first_day date, last_day date, pace bigint)
language sql stable set search_path = nexus, pg_temp as $$
  with z as (select ad_time_zone() tz),
  live as (
    select c.external_id ext, c.starts_at, c.ends_at,
           greatest(c.budget_minor, (c.observed ->> 'budget')::bigint, (
             select max((p.payload ->> 'budgetMinor')::bigint) from action_proposals p
              where p.kind = 'anuncio.presupuesto' and p.payload ->> 'campaignId' = c.id::text and p.state in ('approved', 'executing', 'unknown'))) budget
      from ad_campaigns c
     where c.id is distinct from extra and c.ends_at > now() - interval '3 days'
       and (c.state = 'active' or c.observed ->> 'status' = 'ACTIVE' or c.paused_at > now() - interval '24 hours'
            or exists (select 1 from action_proposals p where p.kind = 'anuncio.activar' and p.payload ->> 'campaignId' = c.id::text
                          and p.state in ('approved', 'executing', 'unknown')))
    union all
    select (select external_id from ad_campaigns where id = extra), extra_starts, extra_ends, extra_budget where extra is not null
  )
  select l.ext, l.budget, (l.starts_at at time zone tz)::date, (l.ends_at at time zone tz)::date,
         ceil(greatest(0, l.budget - coalesce((select sum(spend_minor) from ad_insights_daily i where i.campaign_external_id = l.ext), 0))
              / greatest(1, ceil(extract(epoch from l.ends_at - greatest(l.starts_at, now())) / 86400)))::bigint
    from live l, z
$$;

-- Lo máximo que se puede gastar en un mes, contando lo gastado en campañas ya cerradas o creadas fuera de aquí.
create function ad_month(month date, extra uuid default null, extra_budget bigint default null, extra_starts timestamptz default null, extra_ends timestamptz default null)
returns bigint language sql stable set search_path = nexus, pg_temp as $$
  with c as (select * from ad_commitments(extra, extra_budget, extra_starts, extra_ends)),
       i as (select campaign_external_id ext, sum(spend_minor) filter (where day < month) before,
                    sum(spend_minor) filter (where day >= month and day < month + interval '1 month') inside
               from ad_insights_daily group by 1)
  select (coalesce((select sum(greatest(c.budget - coalesce(i.before, 0), coalesce(i.inside, 0))) from c left join i on i.ext = c.ext
                     where c.first_day < month + interval '1 month' and c.last_day >= month), 0)
        + coalesce((select sum(i.inside) from i where not exists (
                     select 1 from c where c.ext = i.ext and c.first_day < month + interval '1 month' and c.last_day >= month)), 0))::bigint
$$;

create function ad_day(d date, extra uuid default null, extra_budget bigint default null, extra_starts timestamptz default null, extra_ends timestamptz default null)
returns bigint language sql stable set search_path = nexus, pg_temp as $$
  select coalesce(sum(pace), 0)::bigint from ad_commitments(extra, extra_budget, extra_starts, extra_ends) where d between first_day and last_day
$$;

create function ad_cap_obstacle(campaign uuid, budget bigint, cur text, starts timestamptz, ends timestamptz) returns text
language plpgsql stable set search_path = nexus, pg_temp as $$
declare
  l spend_limits;
  today date := (greatest(starts, now()) at time zone ad_time_zone())::date;
  last date := (ends at time zone ad_time_zone())::date;
begin
  select * into l from spend_limits where scope = 'anuncios';
  if l.daily_minor is null or l.monthly_minor is null or l.campaign_minor is null then return 'no_cap'; end if;
  if cur is distinct from l.currency or cur is distinct from (select data ->> 'currency' from meta_cache where key = 'ads') then return 'ad_currency'; end if;
  if budget > l.campaign_minor then return 'cap_campaign'; end if;
  if exists (select 1 from generate_series(today, last, interval '1 day') d where ad_day(d::date, campaign, budget, starts, ends) > l.daily_minor) then
    return 'cap_daily';
  end if;
  if exists (select 1 from generate_series(date_trunc('month', today::timestamp), last, interval '1 month') m
              where ad_month(m::date, campaign, budget, starts, ends) > l.monthly_minor) then
    return 'cap_monthly';
  end if;
  return null;
end $$;

-- Por qué no puede salir ahora una operación de publicidad. Se mira al prepararla, al aprobarla y al salir.
create function ad_obstacle(proposal uuid) returns text
language plpgsql stable set search_path = nexus, pg_temp as $$
declare
  p action_proposals;
  c ad_campaigns;
  budget bigint;
  ends timestamptz;
  account jsonb;
begin
  select * into p from action_proposals where id = proposal;
  select * into c from ad_campaigns where id = (p.payload ->> 'campaignId')::uuid;
  select data into account from meta_cache where key = 'ads';
  if exists (select 1 from approvals a join users u on u.id = a.approved_by
              where a.proposal_id = p.id and (u.status <> 'active' or u.role <> 'propietario')) then return 'ad_approver'; end if;
  if c.id is null then return 'ad_state'; end if;
  if (account ->> 'connected')::boolean is not true then return 'ad_account'; end if;
  if p.kind = 'anuncio.pausar' then
    return case when c.external_id is null or not (c.state = 'active' or coalesce(c.observed ->> 'status', '') = 'ACTIVE') then 'ad_state' end;
  end if;
  if (account ->> 'active')::boolean is not true then return 'ad_account'; end if;

  budget := (p.payload ->> 'budgetMinor')::bigint;
  ends := (p.payload ->> 'endsAt')::timestamptz;
  if p.kind = 'anuncio.crear' then
    if c.state <> 'proposed' or c.external_id is not null then return 'ad_state'; end if;
  else
    if c.external_id is null or c.adset_external_id is null then return 'ad_state'; end if;
    if p.kind = 'anuncio.activar' and c.state <> 'paused' or c.state not in ('paused', 'active') then return 'ad_state'; end if;
    if exists (select 1 from ads where campaign_id = c.id and external_id is null) then return 'ad_incomplete'; end if;
    if c.drift <> '[]' or c.budget_minor is distinct from coalesce((p.payload -> 'before' ->> 'budgetMinor')::bigint, budget)
       or c.ends_at is distinct from coalesce((p.payload -> 'before' ->> 'endsAt')::timestamptz, ends) then return 'ad_changed'; end if;
  end if;
  -- Meta exige dejar al menos un 10 % por encima de lo gastado.
  if budget < 1.1 * (select sum(spend_minor) from ad_insights_daily where campaign_external_id = c.external_id) then return 'ad_spent'; end if;
  if ends < greatest(c.starts_at, now()) + interval '24 hours' then return 'ad_late'; end if;
  return ad_cap_obstacle(c.id, budget, p.currency, c.starts_at, ends);
end $$;

-- ─── Recomendaciones ────────────────────────────────────────────────────────

create table ad_recommendations (
  id           uuid primary key default gen_random_uuid(),
  campaign_id  uuid references ad_campaigns(id) on delete cascade,
  action       text not null check (action in ('pausar', 'presupuesto', 'revisar')),
  budget_minor bigint check (budget_minor > 0),
  title        text not null,
  data         jsonb not null check (jsonb_array_length(data) > 0),
  reason       text not null check (length(reason) > 0),
  effect       text not null check (length(effect) > 0),
  origin       text not null check (origin in ('ai', 'rule')),
  rule         text,
  ai_run_id    uuid references ai_runs(id),
  state        text not null default 'open' check (state in ('open', 'prepared', 'dismissed')),
  proposal_id  uuid references action_proposals(id),
  created_at   timestamptz not null default now(),
  check ((origin = 'ai') = (ai_run_id is not null) and (origin = 'rule') = (rule is not null)),
  check (action <> 'presupuesto' or budget_minor is not null)
);
-- Una regla no repite lo que ya dijo de una campaña.
create unique index on ad_recommendations (campaign_id, rule) where rule is not null and state <> 'dismissed';

-- ─── Atribución ─────────────────────────────────────────────────────────────
-- El anuncio desde el que alguien abrió la conversación. De qué anuncio viene una
-- venta se calcula al preguntarlo: así unir o separar fichas no deja nada desfasado.

create table attribution_touches (
  id              uuid primary key default gen_random_uuid(),
  contact_id      uuid not null references contacts(id),
  channel         text not null check (channel in ('whatsapp', 'messenger')),
  message_ref     text not null unique,                   -- el mensaje que lo trajo: repetir el aviso no suma
  ad_external_id  text not null,
  ad_title        text,
  click_id        text,
  occurred_at     timestamptz not null
);
create index on attribution_touches (contact_id, occurred_at desc);
create index on attribution_touches (ad_external_id);

-- El último anuncio de la persona en los 90 días anteriores.
create function ad_touch(contact uuid, at timestamptz) returns attribution_touches
language sql stable set search_path = nexus, pg_temp as $$
  select t.* from attribution_touches t join contacts k on k.id = t.contact_id
   where coalesce(k.merged_into, k.id) = (select coalesce(merged_into, id) from contacts where id = contact)
     and t.occurred_at <= at and t.occurred_at > at - interval '90 days'
   order by t.occurred_at desc limit 1
$$;

-- ─── Envíos a varios ────────────────────────────────────────────────────────
-- Una aprobación cubre una lista cerrada. Cada mensaje es una propuesta hija: pasa por
-- el mismo cerrojo que los demás (permiso, bloqueo, parada) y se ve en su conversación.

create table message_campaigns (
  id              uuid primary key default gen_random_uuid(),
  name            text not null check (length(name) between 1 and 120),
  message         jsonb not null,
  office_hours    boolean not null default true,
  state           text not null default 'draft' check (state in ('draft', 'proposed', 'sending', 'paused', 'done', 'cancelled')),
  paused_reason   text,
  proposal_id     uuid unique references action_proposals(id),
  recipients_hash text,
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now()
);
create table message_campaign_recipients (
  campaign_id  uuid not null references message_campaigns(id),
  contact_id   uuid not null references contacts(id),
  state        text not null default 'pending' check (state in ('pending', 'queued', 'sent', 'failed', 'unknown', 'skipped')),
  reason       text,
  proposal_id  uuid unique references action_proposals(id),
  updated_at   timestamptz not null default now(),
  primary key (campaign_id, contact_id)
);
create index on message_campaign_recipients (campaign_id, state);

create function recipients_hash(send uuid) returns text language sql stable set search_path = nexus, pg_temp as $$
  select encode(sha256(convert_to(coalesce(string_agg(contact_id::text, ',' order by contact_id), ''), 'UTF8')), 'hex')
    from message_campaign_recipients where campaign_id = send
$$;

create function guard_recipient() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if (select state from message_campaigns where id = new.campaign_id) <> 'draft' then raise exception 'la lista de destinatarios está cerrada'; end if;
  elsif (new.campaign_id, new.contact_id) is distinct from (old.campaign_id, old.contact_id) then
    raise exception 'la lista de destinatarios está cerrada';
  elsif old.state in ('sent', 'unknown') and new.state in ('pending', 'queued') then
    raise exception 'a esa persona ya se le envió';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger guard_recipient before insert or update on message_campaign_recipients for each row execute function guard_recipient();

create function mass_obstacle(proposal uuid) returns text
language sql stable set search_path = nexus, pg_temp as $$
  select case
    when exists (select 1 from approvals a join users u on u.id = a.approved_by
                  where a.proposal_id = p.id and (u.status <> 'active' or u.role not in ('propietario', 'marketing'))) then 'mass_approver'
    when s.id is null or s.state <> 'proposed' or s.proposal_id <> p.id then 'mass_state'
    when p.payload ->> 'recipientsHash' is distinct from recipients_hash(s.id) or p.payload -> 'message' is distinct from s.message then 'mass_state'
  end from action_proposals p left join message_campaigns s on s.id = (p.payload ->> 'sendId')::uuid where p.id = proposal
$$;

-- Lo aprobado, con el nombre de pila de cada persona donde pone {nombre}. Nada más cambia.
create function mass_message(message jsonb, contact uuid) returns jsonb
language sql stable set search_path = nexus, pg_temp as $$
  select replace(message::text, '{nombre}', substring(j, 2, length(j) - 2))::jsonb
    from (select to_json(coalesce((select nullif(split_part(trim(regexp_replace(coalesce(n.name, n.profile_name), '\s+', ' ', 'g')), ' ', 1), '')
                                     from contacts k join contacts n on n.id = coalesce(k.merged_into, k.id) where k.id = contact), 'cliente'))::text j) x
$$;

-- De lunes a viernes de 7 a 19 y los sábados de 8 a 15, hora del negocio (Ley 2300 de 2023). No conoce los festivos.
create function in_office_hours(at timestamptz) returns boolean language sql stable set search_path = nexus, pg_temp as $$
  select case extract(isodow from l) when 7 then false when 6 then l::time >= '08:00' and l::time < '15:00'
              else l::time >= '07:00' and l::time < '19:00' end
    from (select at at time zone coalesce(time_zone, 'America/Bogota') l from business_profile) x
$$;

-- ─── Cerrojos ───────────────────────────────────────────────────────────────

alter table action_proposals add column parent_id uuid references action_proposals(id);
create index on action_proposals (parent_id) where parent_id is not null;

-- Lo que se aprueba es lo que se puede gastar, y solo dentro de Facebook.
create function guard_kind() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if new.parent_id is distinct from old.parent_id then raise exception 'propuesta inmutable: crea una nueva'; end if;
    return new;
  end if;
  if new.kind in ('anuncio.crear', 'anuncio.activar', 'anuncio.presupuesto') then
    if not placements_ok(array(select jsonb_array_elements_text(new.payload -> 'placements'))) then
      raise exception 'ubicación no admitida: solo Facebook';
    end if;
    if new.max_spend_minor is null or new.max_spend_minor is distinct from (new.payload ->> 'budgetMinor')::bigint then
      raise exception 'el gasto máximo no es el presupuesto';
    end if;
  end if;
  if new.parent_id is not null and new.kind <> 'whatsapp.mensaje' then raise exception 'un envío a varios solo lleva mensajes de WhatsApp'; end if;
  return new;
end $$;
create trigger guard_kind before insert or update on action_proposals for each row execute function guard_kind();

-- Aprobar un gasto también pasa por el tope. El bloqueo pone en fila a las demás.
create function guard_ad_approval() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
declare
  obstacle text;
begin
  perform 1 from spend_limits where scope = 'anuncios' for update;
  obstacle := ad_obstacle(new.id);
  if obstacle is not null then raise exception 'destino no disponible: %', obstacle; end if;
  return new;
end $$;
create trigger guard_ad_approval before update of state on action_proposals
  for each row when (new.state = 'approved' and old.state <> 'approved' and new.kind like 'anuncio.%') execute function guard_ad_approval();

-- Un mensaje de un envío a varios hereda la aprobación de su lista, y solo de ella.
create function guard_child_approval() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
declare
  p action_proposals;
begin
  select * into p from action_proposals where id = new.proposal_id;
  if p.parent_id is null then return new; end if;
  if not exists (
    select 1 from action_proposals m
      join approvals a on a.proposal_id = m.id and a.approved_by = new.approved_by
      join users u on u.id = a.approved_by and u.status = 'active' and u.role in ('propietario', 'marketing')
      join message_campaigns s on s.proposal_id = m.id and s.state = 'sending'
      join message_campaign_recipients r on r.campaign_id = s.id and r.proposal_id = p.id and r.state = 'queued'
      join contacts k on k.id = r.contact_id
      join conversations c on c.id = p.conversation_id and c.contact_id = coalesce(k.merged_into, k.id)
     where m.id = p.parent_id and m.kind = 'masivo.enviar' and m.state = 'executed'
       and p.payload -> 'message' = mass_message(m.payload -> 'message', r.contact_id)) then
    raise exception 'ese mensaje no está en la lista aprobada';
  end if;
  return new;
end $$;
create trigger guard_child_approval before insert on approvals for each row execute function guard_child_approval();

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
  elsif p.kind like 'anuncio.%' then
    perform 1 from spend_limits where scope = 'anuncios' for update;
    obstacle := ad_obstacle(p.id);
  elsif p.kind = 'masivo.enviar' then
    obstacle := mass_obstacle(p.id);
  end if;
  if obstacle is not null then
    raise exception 'destino no disponible: %', obstacle;
  end if;
  return new;
end $$;

-- ─── Lo hecho se refleja aquí ───────────────────────────────────────────────

create function sync_ad() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
declare
  campaign uuid := (new.payload ->> 'campaignId')::uuid;
  ext text;
  err text;
begin
  select e.external_id, e.error into ext, err from outbound_executions e join approvals a on a.id = e.approval_id where a.proposal_id = new.id;
  if new.state = 'executed' then
    update ad_campaigns set changed_at = clock_timestamp(), last_error = null,
           state = case new.kind when 'anuncio.activar' then 'active' when 'anuncio.presupuesto' then state else 'paused' end,
           external_id = case new.kind when 'anuncio.crear' then ext else external_id end,
           paused_at = case new.kind when 'anuncio.pausar' then now() when 'anuncio.activar' then null else paused_at end,
           budget_minor = case new.kind when 'anuncio.presupuesto' then (new.payload ->> 'budgetMinor')::bigint else budget_minor end,
           ends_at = case new.kind when 'anuncio.presupuesto' then (new.payload ->> 'endsAt')::timestamptz else ends_at end,
           expected = expected || case new.kind
             when 'anuncio.activar' then '{"status": "ACTIVE"}' when 'anuncio.pausar' then '{"status": "PAUSED"}'
             when 'anuncio.presupuesto' then jsonb_build_object('budget', new.payload -> 'budgetMinor', 'end', new.payload -> 'endsAt') else '{}' end
     where id = campaign;
  elsif new.kind = 'anuncio.crear' and new.state in ('rejected', 'expired', 'cancelled', 'failed') then
    update ad_campaigns set state = 'draft', changed_at = clock_timestamp(), last_error = coalesce(err, new.cancel_reason) where id = campaign;
  end if;
  -- Salga bien, mal o en duda, se vuelve a leer cómo quedó en Meta.
  if new.state in ('executed', 'failed', 'unknown') then insert into jobs_outbox (queue, ref_id) values ('biblioteca', new.id); end if;
  return null;
end $$;
create trigger sync_ad after update of state on action_proposals
  for each row when (new.state <> old.state and new.kind like 'anuncio.%') execute function sync_ad();

create function sync_mass() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
declare
  send uuid := (new.payload ->> 'sendId')::uuid;
begin
  if new.state = 'executed' then
    update message_campaigns set state = 'sending' where id = send;
    insert into jobs_outbox (queue, ref_id) values ('masivos', send);
  elsif new.state in ('rejected', 'expired', 'cancelled', 'failed') then
    update message_campaigns set state = 'cancelled' where id = send;
  end if;
  return null;
end $$;
create trigger sync_mass after update of state on action_proposals
  for each row when (new.state <> old.state and new.kind = 'masivo.enviar') execute function sync_mass();

-- Cancelado sin motivo es que alguien lo frenó antes de salir: vuelve a la lista y se podrá reanudar.
create function sync_recipient() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  update message_campaign_recipients r
     set state = case when new.state = 'executed' then 'sent' when new.state in ('failed', 'unknown') then new.state::text
                      when new.cancel_reason is null then 'pending' else 'skipped' end,
         proposal_id = case when new.state in ('cancelled', 'expired') and new.cancel_reason is null then null else r.proposal_id end,
         reason = coalesce(new.cancel_reason, (select e.error from outbound_executions e join approvals a on a.id = e.approval_id where a.proposal_id = new.id))
   where r.proposal_id = new.id;
  return null;
end $$;
create trigger sync_recipient after update of state on action_proposals
  for each row when (new.parent_id is not null and new.state <> old.state and new.state in ('executed', 'failed', 'unknown', 'cancelled', 'expired'))
  execute function sync_recipient();

-- Un envío a varios no desarchiva ni pone arriba cientos de conversaciones.
create or replace function sync_message() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
declare
  msg jsonb := new.payload -> 'message';
  ext text;
  err text;
begin
  if new.state = 'approved' then
    if msg ->> 'type' <> 'reaction' then
      insert into messages (id, conversation_id, direction, proposal_id, type, body, payload, file_id, reply_to, status)
      values (new.id, new.conversation_id, 'out', new.id, msg ->> 'type',
              coalesce(msg ->> 'text', msg ->> 'caption', msg ->> 'preview'), msg,
              (msg ->> 'fileId')::uuid, msg ->> 'replyTo', 'queued');
      if new.parent_id is null then update conversations set last_message_at = now(), is_archived = false where id = new.conversation_id; end if;
    end if;
    return null;
  end if;

  select e.external_id, e.error into ext, err
    from outbound_executions e join approvals a on a.id = e.approval_id where a.proposal_id = new.id;
  if msg ->> 'type' = 'reaction' then
    if new.state = 'executed' then
      update messages set own_reaction = nullif(msg ->> 'emoji', '') where id = (msg ->> 'messageId')::uuid;
    end if;
    return null;
  end if;

  update messages set
    external_id = coalesce(external_id, ext),
    error = case new.state when 'expired' then 'No salió a tiempo' else coalesce(err, new.cancel_reason) end,
    status = case new.state
      when 'executing' then 'sending' when 'executed' then 'sent' when 'failed' then 'failed'
      when 'unknown' then 'unknown' when 'cancelled' then 'cancelled' when 'expired' then 'cancelled'
      else status end
  where proposal_id = new.id;
  if ext is not null then
    perform apply_message_status(ext);
    if new.kind = 'messenger.mensaje' then perform apply_watermarks(new.conversation_id); end if;
  end if;
  return null;
end $$;

create function announce_marketing() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  perform pg_notify('nexus', 'marketing');
  return null;
end $$;
do $$ declare t text; begin
  foreach t in array array['strategies', 'audiences', 'creatives', 'ad_campaigns', 'ads', 'ad_recommendations', 'message_campaigns', 'message_campaign_recipients'] loop
    execute format('create trigger announce after insert or update on nexus.%I for each statement execute function nexus.announce_marketing()', t);
  end loop;
end $$;

-- ─── Inteligencia artificial ────────────────────────────────────────────────

alter table ai_runs drop constraint ai_runs_task_check;
alter table ai_runs add constraint ai_runs_task_check check (task in ('analizar', 'responder', 'investigar', 'redactar', 'recomendar'));
alter table prompt_versions drop constraint prompt_versions_task_check;
alter table prompt_versions add constraint prompt_versions_task_check check (task in ('analizar', 'responder', 'investigar', 'redactar', 'recomendar'));
alter table ai_runs add column input jsonb;
alter table ai_runs add constraint ai_runs_input_check check ((input is not null) = (task in ('investigar', 'redactar', 'recomendar')));

-- ─── Borrado de datos personales ────────────────────────────────────────────

create or replace function erase_contact(contact uuid) returns setof uuid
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
  update message_campaign_recipients set state = 'skipped', reason = 'Datos borrados a petición' where contact_id = any(people) and state in ('pending', 'queued');

  select coalesce(array_agg(value), '{}') into ids from contact_identities where contact_id = any(people) and length(value) >= 6;
  update webhook_events w set body = null
   where w.body is not null and w.processed_at is not null
     and exists (select 1 from unnest(ids) v where position(v in w.body::text) > 0);

  select coalesce(array_agg(f.id), '{}') into attached from files f
   where f.id in (select file_id from messages where conversation_id = any(convs) and file_id is not null
                  union select (payload -> 'message' ->> 'fileId')::uuid from action_proposals where conversation_id = any(convs))
     -- Un archivo reenviado a otra persona sigue siendo de la otra conversación.
     and not exists (select 1 from messages m where m.file_id = f.id and m.conversation_id <> all(convs))
     and not exists (select 1 from creatives c where c.file_id = f.id)
     and not exists (select 1 from action_proposals p where p.kind = 'pagina.publicar' and p.payload ->> 'fileId' = f.id::text);

  delete from message_status_events e using messages m where m.conversation_id = any(convs) and e.external_id = m.external_id;
  delete from messages where conversation_id = any(convs);
  update files set state = 'erasing', name = null, external_id = null, source_url = null, sha256 = null where id = any(attached);
  update outbound_executions e set external_id = null, error = null
    from approvals a join action_proposals p on p.id = a.proposal_id
   where e.approval_id = a.id and p.conversation_id = any(convs);
  update action_proposals set erased_at = now() where conversation_id = any(convs) and erased_at is null;
  update action_proposals set cancel_reason = null where conversation_id = any(convs) and cancel_reason is not null;

  -- Resúmenes, borradores y casos de evaluación. Queda el consumo, que no dice nada de la persona.
  update ai_runs set result = null, sources = '[]',
         state = case when state = 'queued' then 'skipped' else state end,
         reason = case when state = 'queued' then 'cambio' else reason end
   where conversation_id = any(convs) or case_id in (select id from ai_cases where conversation_id = any(convs));
  delete from ai_cases where conversation_id = any(convs);

  -- Queda el anuncio, para que cuadren los resultados; el identificador del clic señala a la persona y se va.
  update attribution_touches set click_id = null, message_ref = id::text where contact_id = any(people);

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

-- ─── Permisos ───────────────────────────────────────────────────────────────

grant select on strategies, strategy_versions, audiences, creatives, meta_lookups, ad_campaigns, ads, ad_insights_daily, ad_account_daily,
  ad_recommendations, attribution_touches, message_campaigns, message_campaign_recipients to nexus_app;
grant insert, update on strategies, audiences, creatives, meta_lookups, ad_campaigns, ads, ad_insights_daily, ad_account_daily,
  ad_recommendations, message_campaigns, message_campaign_recipients to nexus_app;
grant insert on spend_limits, strategy_versions, attribution_touches to nexus_app;
-- Borradores de campaña, y días que Meta deja de informar.
grant delete on ad_campaigns, ads, ad_insights_daily, meta_lookups to nexus_app;
