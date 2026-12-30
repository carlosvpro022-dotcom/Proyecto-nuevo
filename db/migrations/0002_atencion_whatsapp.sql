-- Fase 3: contactos, conversaciones y mensajes de WhatsApp.
set local search_path = nexus;

create table contacts (
  id           uuid primary key default gen_random_uuid(),
  name         text check (length(name) <= 120),       -- el que pone el equipo
  profile_name text,                                   -- el que muestra WhatsApp
  notes        text check (length(notes) <= 4000),
  is_blocked   boolean not null default false,
  merged_into  uuid references contacts(id),           -- la misma persona, vista por dos vías
  created_at   timestamptz not null default now()
);

-- Una persona puede llegar sin teléfono, y su identificador cambia si cambia de número.
create table contact_identities (
  id         uuid primary key default gen_random_uuid(),
  contact_id uuid not null references contacts(id),
  channel    text not null check (channel in ('whatsapp', 'messenger')),
  kind       text not null check (kind in ('phone', 'user_id')),
  value      text not null check (length(value) between 1 and 200),
  is_current boolean not null default true,
  created_at timestamptz not null default now(),
  unique (channel, kind, value)
);
create index on contact_identities (contact_id);

create table labels (
  id    uuid primary key default gen_random_uuid(),
  name  text not null unique check (length(name) between 1 and 40),
  color text not null check (color ~ '^#[0-9a-f]{6}$')
);
insert into labels (name, color) values
  ('Nuevo cliente', '#15803d'), ('Pedido pendiente', '#b45309'), ('Pago recibido', '#0369a1'),
  ('Incidencia', '#b91c1c'), ('Cerrado', '#475569');

create table contact_labels (
  contact_id uuid not null references contacts(id),
  label_id   uuid not null references labels(id) on delete cascade,
  primary key (contact_id, label_id)
);

create table conversations (
  id              uuid primary key default gen_random_uuid(),
  contact_id      uuid not null references contacts(id),
  channel         text not null check (channel in ('whatsapp', 'messenger')),
  assigned_to     uuid references users(id),
  last_message_at timestamptz,
  last_inbound_at timestamptz,                         -- base de la ventana de 24 h
  unread_count    integer not null default 0,
  is_archived     boolean not null default false,
  is_pinned       boolean not null default false,
  is_muted        boolean not null default false,
  created_at      timestamptz not null default now(),
  unique (contact_id, channel)
);
create index on conversations (is_pinned desc, last_message_at desc);

-- Adjuntos. Los bytes están en el almacén privado.
create table files (
  id           uuid primary key default gen_random_uuid(),
  external_id  text,                                   -- identificador en Meta, si llegó de un cliente
  mime         text not null,
  name         text,
  size         bigint,
  sha256       text,
  state        text not null check (state in ('pending', 'ready', 'error')),
  created_by   uuid references users(id),
  created_at   timestamptz not null default now()
);

-- Las propuestas de WhatsApp pertenecen a una conversación.
alter table action_proposals add column conversation_id uuid
  generated always as ((payload ->> 'conversationId')::uuid) stored references conversations(id);
alter table action_proposals add check (kind not like 'whatsapp.%' or conversation_id is not null);
create index on action_proposals (conversation_id) where conversation_id is not null;

create table messages (
  id                uuid primary key default gen_random_uuid(),
  seq               bigint generated always as identity,
  conversation_id   uuid not null references conversations(id),
  external_id       text unique,
  direction         text not null check (direction in ('in', 'out')),
  proposal_id       uuid unique references action_proposals(id),
  type              text not null,
  body              text,
  payload           jsonb,
  file_id           uuid references files(id),
  reply_to          text,                              -- external_id del mensaje citado
  status            text not null check (status in
    ('received', 'queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'unknown', 'cancelled')),
  error             text,
  pricing           jsonb,
  customer_reaction text,
  own_reaction      text,
  sent_at           timestamptz not null default now(),
  -- Ningún mensaje sale sin una propuesta, que a su vez exige aprobación.
  check ((direction = 'in') = (proposal_id is null))
);
create index on messages (conversation_id, sent_at desc, seq desc);
create index on messages (file_id) where file_id is not null;

-- Se guardan todos los estados, aunque el mensaje aún no tenga su identificador.
create table message_status_events (
  external_id text not null,
  status      text not null check (status in ('sent', 'delivered', 'read', 'failed')),
  error       text,
  pricing     jsonb,
  at          timestamptz not null,
  primary key (external_id, status)
);

create table webhook_events (
  id           uuid primary key default gen_random_uuid(),
  hash         text not null unique,
  body         jsonb,                                  -- se vacía a los 30 días
  received_at  timestamptz not null default now(),
  processed_at timestamptz
);

-- Antiguas respuestas automáticas: ahora solo preparan borradores.
create table draft_rules (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  kind        text not null check (kind in ('welcome', 'away', 'keyword')),
  enabled     boolean not null default true,
  keyword     text,
  match_type  text not null default 'contains' check (match_type in ('contains', 'equals', 'starts_with')),
  reply_text  text not null,
  active_from integer check (active_from between 0 and 1439),
  active_to   integer check (active_to between 0 and 1439),
  priority    integer not null default 0,
  created_at  timestamptz not null default now(),
  check (kind <> 'keyword' or keyword is not null)
);
create table rule_firings (
  rule_id    uuid not null references draft_rules(id) on delete cascade,
  contact_id uuid not null references contacts(id),
  fired_at   timestamptz not null,
  primary key (rule_id, contact_id)
);

-- Copia de lectura de lo que hay en Meta: plantillas, catálogo y perfil.
create table meta_cache (
  key       text primary key,
  data      jsonb not null,
  synced_at timestamptz not null default now()
);

alter table jobs_outbox add column attempts integer not null default 0, add column failed_at timestamptz;

-- ─── Estado de los mensajes ─────────────────────────────────────────────────

create function status_rank(s text) returns integer language sql immutable as $$
  select case s when 'sent' then 1 when 'failed' then 2 when 'delivered' then 3 when 'read' then 4 else 0 end
$$;

-- El estado es siempre el más avanzado de los recibidos, lleguen en el orden que lleguen.
create function apply_message_status(ext text) returns void
language plpgsql set search_path = nexus, pg_temp as $$
begin
  -- El estado puede llegar a la vez que la respuesta del envío. Con este cierre,
  -- quien pase segundo ve lo que guardó el primero.
  perform pg_advisory_xact_lock(hashtextextended(ext, 0));
  update messages m
     set status = e.status, error = e.error,
         pricing = coalesce((select pricing from message_status_events
                              where external_id = ext and pricing is not null order by at desc limit 1), m.pricing)
    from (select * from message_status_events where external_id = ext
           order by status_rank(status) desc limit 1) e
   where m.external_id = ext and m.direction = 'out' and status_rank(e.status) >= status_rank(m.status);
end $$;

-- El mensaje aparece en la conversación al aprobarse, con el contenido aprobado,
-- y sigue el estado de su propuesta.
create function sync_message() returns trigger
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
      update conversations set last_message_at = now(), is_archived = false where id = new.conversation_id;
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
    error = case new.state when 'expired' then 'No salió a tiempo' else err end,
    status = case new.state
      when 'executing' then 'sending' when 'executed' then 'sent' when 'failed' then 'failed'
      when 'unknown' then 'unknown' when 'cancelled' then 'cancelled' when 'expired' then 'cancelled'
      else status end
  where proposal_id = new.id;
  if ext is not null then perform apply_message_status(ext); end if;
  return null;
end $$;
create trigger sync_message after update of state on action_proposals
  for each row when (new.state <> old.state and new.kind = 'whatsapp.mensaje') execute function sync_message();

-- ─── A quién no se puede escribir ───────────────────────────────────────────

create function outgoing_obstacle(conv uuid, message jsonb) returns text
language sql stable set search_path = nexus, pg_temp as $$
  select case
    when k.is_blocked then 'blocked'
    when message ->> 'type' is distinct from 'template'
         and (c.last_inbound_at is null or c.last_inbound_at <= now() - interval '24 hours') then 'window'
  end from conversations c join contacts k on k.id = c.contact_id where c.id = conv
$$;

-- Se comprueba también en el último momento, por si cambió después de aprobar.
create function guard_whatsapp() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
declare
  obstacle text;
begin
  select outgoing_obstacle(p.conversation_id, p.payload -> 'message') into obstacle
    from approvals a join action_proposals p on p.id = a.proposal_id
   where a.id = new.approval_id and p.kind = 'whatsapp.mensaje';
  if obstacle is not null then
    raise exception 'destinatario no disponible: %', obstacle;
  end if;
  return new;
end $$;
create trigger guard_whatsapp before insert on outbound_executions
  for each row execute function guard_whatsapp();

-- ─── Avisos a las pantallas abiertas ────────────────────────────────────────
-- Solo viaja el identificador; cada pantalla vuelve a pedir lo que puede ver.

create function announce() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  if tg_table_name = 'conversations' then
    perform pg_notify('nexus', new.id::text);
  elsif tg_table_name = 'contacts' then
    perform pg_notify('nexus', id::text) from conversations where contact_id = new.id;
  elsif tg_table_name = 'files' then
    perform pg_notify('nexus', conversation_id::text) from messages where file_id = new.id;
  elsif new.conversation_id is not null then
    perform pg_notify('nexus', new.conversation_id::text);
  end if;
  return null;
end $$;
create trigger announce after insert or update on conversations for each row execute function announce();
create trigger announce after insert or update on messages for each row execute function announce();
create trigger announce after insert or update on action_proposals for each row execute function announce();
create trigger announce after update on contacts for each row execute function announce();
create trigger announce after update on files for each row execute function announce();

-- ─── Permisos ───────────────────────────────────────────────────────────────

grant select on all tables in schema nexus to nexus_app;
grant insert, update on contacts, contact_identities, labels, conversations, files, messages, webhook_events,
  message_status_events, draft_rules, rule_firings, meta_cache to nexus_app;
grant insert on contact_labels to nexus_app;
-- Lo único que la aplicación puede borrar: clasificación y reglas, nunca conversaciones.
grant delete on labels, contact_labels, draft_rules to nexus_app;
