-- Inteligencia artificial: conocimiento, ejecuciones, gasto y evaluación.
-- La IA solo puede dejar borradores: el cerrojo de aprobación no cambia.
set local search_path = nexus, pg_temp;

-- ─── Ajustes y tope de gasto ────────────────────────────────────────────────

create table spend_limits (
  scope          text primary key check (scope in ('ia')),
  monthly_minor  bigint check (monthly_minor > 0),   -- nulo: sin fijar, y entonces no se gasta nada
  currency       char(3) not null,
  changed_by     uuid references users(id),
  changed_at     timestamptz not null default now()
);
insert into spend_limits (scope, currency) values ('ia', 'USD');

create table ai_settings (
  id             boolean primary key default true check (id),
  enabled        boolean not null default false,
  model          text not null default 'claude-opus-5-6',
  auto_draft     boolean not null default true,
  auto_analysis  boolean not null default true,
  is_connected   boolean not null default false,     -- lo anota el worker, que es quien tiene la credencial
  updated_at     timestamptz not null default now()
);
insert into ai_settings default values;

-- ─── Conocimiento e instrucciones ───────────────────────────────────────────

create table knowledge_items (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('producto', 'precio', 'requisito', 'politica', 'horario', 'tono')),
  title       text not null check (length(title) between 1 and 120),
  body        text not null check (length(body) between 1 and 4000),
  is_active   boolean not null default true,
  updated_by  uuid references users(id),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- El texto exacto que se usó en cada ejecución. Solo inserción.
create table prompt_versions (
  id          uuid primary key default gen_random_uuid(),
  task        text not null check (task in ('analizar', 'responder')),
  hash        text not null,
  body        text not null,
  created_at  timestamptz not null default now(),
  unique (task, hash)
);

-- ─── Evaluación y ejecuciones ───────────────────────────────────────────────

create table ai_cases (
  id               uuid primary key default gen_random_uuid(),
  title            text not null check (length(title) between 1 and 120),
  messages         jsonb not null,
  conversation_id  uuid references conversations(id),   -- para borrarlo si la persona lo pide
  created_by       uuid not null references users(id),
  created_at       timestamptz not null default now()
);

create table ai_runs (
  id                 uuid primary key default gen_random_uuid(),
  task               text not null check (task in ('analizar', 'responder')),
  state              text not null default 'queued' check (state in ('queued', 'running', 'done', 'failed', 'skipped')),
  reason             text,
  conversation_id    uuid references conversations(id),
  case_id            uuid references ai_cases(id) on delete set null,
  requested_by       uuid references users(id),         -- nulo: automática
  proposal_id        uuid unique references action_proposals(id),
  prompt_version_id  uuid references prompt_versions(id),
  model              text,
  seen_seq           bigint,                            -- último mensaje que se tuvo en cuenta
  input_tokens       integer,
  output_tokens      integer,
  cached_tokens      integer,
  cost_micros        bigint not null default 0 check (cost_micros >= 0),   -- millonésimas de dólar
  cost_is_estimate   boolean not null default false,
  result             jsonb,
  sources            jsonb not null default '[]',
  verdict            text check (verdict in ('util', 'cambios', 'no_sirve')),
  invents            boolean,
  judged_by          uuid references users(id),
  created_at         timestamptz not null default now(),
  started_at         timestamptz,
  finished_at        timestamptz,
  check (conversation_id is null or case_id is null),
  check ((verdict is null) = (invents is null) and (verdict is null) = (judged_by is null))
);
create index on ai_runs (conversation_id, task, created_at desc);
create index on ai_runs (case_id, created_at desc);
create index on ai_runs (started_at);
-- Varios mensajes seguidos del mismo cliente esperan a una sola ejecución.
create unique index ai_runs_en_espera on ai_runs (conversation_id, task) where state = 'queued';

-- Gastado en el mes natural del negocio. Lo que está en marcha cuenta por su máximo.
create function ai_spent() returns bigint language sql stable set search_path = nexus, pg_temp as $$
  select coalesce(sum(cost_micros), 0)::bigint from ai_runs, business_profile b
   where started_at >= date_trunc('month', now() at time zone coalesce(b.time_zone, 'UTC')) at time zone coalesce(b.time_zone, 'UTC')
$$;

create function ai_unavailable() returns text language sql stable set search_path = nexus, pg_temp as $$
  select case when not s.enabled then 'apagada' when l.monthly_minor is null then 'sin_tope' when not s.is_connected then 'sin_conectar'
              when ai_spent() >= l.monthly_minor * 10000 then 'tope' end
    from ai_settings s, spend_limits l where l.scope = 'ia'
$$;

-- Reserva el coste máximo y empieza. El bloqueo pone en fila a las demás: juntas
-- tampoco pueden pasar del tope. Devuelve el motivo si no puede empezar.
create function start_ai_run(run uuid, max_cost bigint) returns text
language plpgsql set search_path = nexus, pg_temp as $$
declare
  cap bigint;
  why text;
begin
  select monthly_minor * 10000 into cap from spend_limits where scope = 'ia' for update;
  why := ai_unavailable();
  if why is null and ai_spent() + max_cost > cap then why := 'tope'; end if;
  if why is not null then return why; end if;
  update ai_runs set state = 'running', started_at = now(), cost_micros = max_cost, cost_is_estimate = true
   where id = run and state = 'queued';
  if not found then raise exception 'la ejecución ya había empezado'; end if;
  return null;
end $$;

create function announce_ai() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  if new.conversation_id is not null then perform pg_notify('nexus', new.conversation_id::text); end if;
  perform pg_notify('nexus', 'ia');
  return null;
end $$;
create trigger announce after insert or update on ai_runs for each row execute function announce_ai();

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

  -- Resúmenes, borradores y casos de evaluación. Queda el consumo, que no dice nada de la persona.
  update ai_runs set result = null, sources = '[]',
         state = case when state = 'queued' then 'skipped' else state end,
         reason = case when state = 'queued' then 'cambio' else reason end
   where conversation_id = any(convs) or case_id in (select id from ai_cases where conversation_id = any(convs));
  delete from ai_cases where conversation_id = any(convs);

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

grant select on spend_limits, ai_settings, knowledge_items, prompt_versions, ai_cases, ai_runs to nexus_app;
grant update on spend_limits, ai_settings, ai_runs to nexus_app;
grant insert on knowledge_items, prompt_versions, ai_cases, ai_runs to nexus_app;
grant update on knowledge_items to nexus_app;
-- Un caso no se modifica, pero hace falta para poder bloquearlo mientras se usa.
grant update (title) on ai_cases to nexus_app;
-- Cada ejecución guarda copia de lo que usó, y su consumo se conserva.
grant delete on knowledge_items, ai_cases to nexus_app;
