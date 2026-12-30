-- Cimientos: personas, auditoría, aprobación y cola de trabajos.
-- El esquema no se expone por la API pública de Supabase.
create schema nexus;
set local search_path = nexus, pg_temp;

create type user_role as enum ('propietario', 'marketing', 'asesor');
create type user_status as enum ('invited', 'active', 'disabled');
create type action_state as enum
  ('draft', 'pending', 'approved', 'executing', 'executed', 'failed', 'unknown', 'rejected', 'expired', 'cancelled');

create table users (
  id            uuid primary key default gen_random_uuid(),
  auth_user_id  uuid unique,                    -- identidad en Supabase
  email         text not null unique check (email = lower(email)),
  name          text not null check (length(name) between 1 and 120),
  role          user_role not null,
  status        user_status not null default 'invited',
  mfa_enrolled  boolean not null default false,
  created_at    timestamptz not null default now()
);

create table business_profile (
  id          boolean primary key default true check (id),   -- un único negocio
  name        text,
  country     char(2),
  currency    char(3),
  time_zone   text,
  updated_at  timestamptz not null default now()
);
insert into business_profile default values;

create table system_flags (
  id              boolean primary key default true check (id),
  emergency_stop  boolean not null default false,
  reason          text,
  changed_by      uuid references users(id),
  changed_at      timestamptz not null default now()
);
insert into system_flags default values;

create table audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor_type  text not null check (actor_type in ('user', 'system')),
  actor_id    uuid references users(id),
  action      text not null,
  entity      text,
  entity_id   text,
  detail      jsonb not null default '{}',
  ip          text,
  check ((actor_type = 'user') = (actor_id is not null))
);
create index on audit_log (entity, entity_id);

create table action_proposals (
  id               uuid primary key default gen_random_uuid(),
  kind             text not null,
  origin           text not null check (origin in ('human', 'ai', 'rule')),
  summary          text not null,
  payload          jsonb not null,
  payload_hash     text not null,              -- la calcula el disparador, nunca la aplicación
  max_spend_minor  bigint check (max_spend_minor >= 0),
  currency         char(3),
  state            action_state not null default 'draft',
  created_by       uuid references users(id),
  expires_at       timestamptz not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check ((max_spend_minor is null) = (currency is null)),
  check (origin <> 'human' or created_by is not null)
);
create index on action_proposals (state, expires_at);

create table approvals (
  id             uuid primary key default gen_random_uuid(),
  proposal_id    uuid not null unique references action_proposals(id),
  approved_hash  text not null,
  approved_by    uuid not null references users(id),   -- siempre una persona
  approved_at    timestamptz not null default now()
);

create table outbound_executions (
  id           uuid primary key default gen_random_uuid(),
  approval_id  uuid not null unique references approvals(id),   -- una aprobación, un uso
  external_id  text,
  error        text,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz
);

create table jobs_outbox (
  id             uuid primary key default gen_random_uuid(),
  queue          text not null,
  ref_id         uuid not null,
  created_at     timestamptz not null default now(),
  dispatched_at  timestamptz,
  done_at        timestamptz
);
create index on jobs_outbox (created_at) where done_at is null;

-- Huella de lo que la persona ve al aprobar: contenido, tipo y gasto máximo.
create function proposal_hash(p action_proposals) returns text
language sql stable set search_path = nexus, pg_temp as $$
  select encode(sha256(convert_to(jsonb_build_array(
    p.kind, p.summary, p.payload, p.max_spend_minor, p.currency)::text, 'UTF8')), 'hex')
$$;

create function guard_proposal() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.state not in ('draft', 'pending') then
      raise exception 'una propuesta nace como borrador o pendiente';
    end if;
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

  new.payload_hash := proposal_hash(new);
  new.updated_at := now();
  return new;
end $$;
create trigger guard_proposal before insert or update on action_proposals
  for each row execute function guard_proposal();

-- Última barrera antes de salir al exterior.
create function guard_execution() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
declare
  stopped boolean;
  ok boolean;
begin
  -- El bloqueo compartido impide que la parada se active a mitad de camino.
  select emergency_stop into stopped from system_flags for share;
  if stopped is distinct from false then
    raise exception 'parada de emergencia activa';
  end if;

  select p.state = 'approved' and p.expires_at > now() and a.approved_hash = p.payload_hash
    into ok
    from approvals a join action_proposals p on p.id = a.proposal_id
   where a.id = new.approval_id
     for update of p;
  if ok is not true then
    raise exception 'ejecución sin aprobación válida';
  end if;
  return new;
end $$;
create trigger guard_execution before insert on outbound_executions
  for each row execute function guard_execution();

-- Usuario de la aplicación: no es dueño de nada y no puede borrar.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'nexus_app') then
    create role nexus_app nologin;
  end if;
end $$;
grant usage on schema nexus to nexus_app;
grant select on all tables in schema nexus to nexus_app;
grant insert, update on users, action_proposals, jobs_outbox to nexus_app;
grant update on business_profile, system_flags to nexus_app;
grant insert on audit_log, approvals, outbound_executions to nexus_app;
grant update (external_id, error, finished_at) on outbound_executions to nexus_app;
