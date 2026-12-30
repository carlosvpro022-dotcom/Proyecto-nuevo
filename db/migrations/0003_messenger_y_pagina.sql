-- Fase 4: Messenger en la misma bandeja, fusión de contactos y página de Facebook.
set local search_path = nexus;

-- Meta concede (o no) responder a mano hasta 7 días después. Lo declara el propietario.
alter table system_flags add column messenger_human_agent boolean not null default false;
-- Messenger entrega los adjuntos con una dirección, no con un identificador.
alter table files add column source_url text;
-- Momento en que un trabajo puede salir: así se programan las publicaciones.
alter table jobs_outbox add column run_at timestamptz not null default now();
-- Messenger no avisa mensaje a mensaje: «todo lo anterior a esta hora está leído».
alter table conversations add column delivered_until timestamptz, add column read_until timestamptz;

alter table action_proposals
  add column cancel_reason text,
  add check (kind not like 'messenger.%' or conversation_id is not null);

-- Lo que alguien responde desde Facebook, fuera de Nexus. Solo se anota: no sale de aquí.
alter table messages add column is_external boolean not null default false;
alter table messages drop constraint messages_check;
alter table messages add constraint messages_check check (
  case when direction = 'in' then proposal_id is null and not is_external
       else (proposal_id is null) = is_external end);

-- ─── Estados ────────────────────────────────────────────────────────────────

create function apply_watermarks(conv uuid) returns void
language plpgsql set search_path = nexus, pg_temp as $$
begin
  -- El aviso puede llegar a la vez que la respuesta del envío: el segundo ve lo que guardó el primero.
  perform pg_advisory_xact_lock(hashtextextended(conv::text, 0));
  update messages m set status = t.status
    from (select x.id, case when x.at <= c.read_until then 'read' when x.at <= c.delivered_until then 'delivered' end status
            from conversations c
            join lateral (
              select y.id, coalesce((select e.started_at from approvals a join outbound_executions e on e.approval_id = a.id
                                      where a.proposal_id = y.proposal_id), y.sent_at) at
                from messages y
               where y.conversation_id = c.id and y.direction = 'out' and y.external_id is not null
                 and y.status in ('sent', 'delivered')) x on true
           where c.id = conv) t
   where m.id = t.id and status_rank(t.status) > status_rank(m.status);
end $$;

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
drop trigger sync_message on action_proposals;
create trigger sync_message after update of state on action_proposals
  for each row when (new.state <> old.state and new.kind in ('whatsapp.mensaje', 'messenger.mensaje'))
  execute function sync_message();

-- ─── A quién no se puede escribir ───────────────────────────────────────────

drop trigger guard_whatsapp on outbound_executions;
drop function guard_whatsapp();
drop function outgoing_obstacle(uuid, jsonb);

-- Cada canal tiene su ventana. En Messenger, entre 24 h y 7 días solo escribe una
-- persona, y solo si Meta lo concedió: un borrador de una regla no vale.
create function outgoing_obstacle(conv uuid, message jsonb, origin text) returns text
language sql stable set search_path = nexus, pg_temp as $$
  select case
    when k.is_blocked then 'blocked'
    when c.channel = 'whatsapp' and message ->> 'type' is distinct from 'template'
         and (c.last_inbound_at is null or c.last_inbound_at <= now() - interval '24 hours') then 'window_whatsapp'
    when c.channel = 'messenger'
         and (c.last_inbound_at is null or c.last_inbound_at <= now() - case
               when origin = 'human' and (select messenger_human_agent from system_flags) then interval '7 days'
               else interval '24 hours' end) then 'window_messenger'
  end from conversations c join contacts k on k.id = c.contact_id where c.id = conv
$$;

-- ─── Página de Facebook ─────────────────────────────────────────────────────

create table page_posts (
  id           uuid primary key default gen_random_uuid(),
  external_id  text not null unique,
  message      text,
  permalink    text,
  image_url    text,
  published_at timestamptz not null,
  proposal_id  uuid unique references action_proposals(id),   -- si se publicó desde aquí
  removed_at   timestamptz,
  created_at   timestamptz not null default now()
);
create index on page_posts (published_at desc);

create table page_comments (
  id               uuid primary key default gen_random_uuid(),
  external_id      text not null unique,
  post_external_id text not null,          -- el comentario puede llegar antes que su publicación
  parent_external_id text,
  author_name      text,
  from_page        boolean not null default false,
  message          text,
  commented_at     timestamptz not null,
  removed_at       timestamptz
);
create index on page_comments (post_external_id, commented_at);

-- Por qué no puede salir ahora una operación de la página. Se mira al aprobar y otra vez al salir.
create function page_obstacle(proposal uuid) returns text
language sql stable set search_path = nexus, pg_temp as $$
  select case
    when exists (select 1 from approvals a join users u on u.id = a.approved_by
                  where a.proposal_id = p.id and (u.status <> 'active' or u.role not in ('propietario', 'marketing'))) then 'approver'
    when p.kind in ('pagina.editar', 'pagina.borrar') then (
      select case when count(*) = 0 then 'gone'
                  when bool_or(x.message is distinct from p.payload ->> 'before') then 'changed' end
        from page_posts x where x.external_id = p.payload ->> 'target' and x.removed_at is null)
    when p.kind = 'pagina.responder' then (
      select case when count(*) = 0 then 'gone'
                  when bool_or(x.message is distinct from p.payload ->> 'before') then 'changed' end
        from page_comments x where x.external_id = p.payload ->> 'target' and x.removed_at is null)
    when (p.payload ->> 'publishAt')::timestamptz > now() then 'early'
  end from action_proposals p where p.id = proposal
$$;

create function guard_destination() returns trigger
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
    obstacle := outgoing_obstacle(p.conversation_id, p.payload -> 'message', p.origin);
  elsif p.kind like 'pagina.%' then
    obstacle := page_obstacle(p.id);
  end if;
  if obstacle is not null then
    raise exception 'destino no disponible: %', obstacle;
  end if;
  return new;
end $$;
create trigger guard_destination before insert on outbound_executions
  for each row execute function guard_destination();

-- Lo hecho se refleja en la copia local sin esperar a la siguiente lectura.
create function sync_page() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
declare
  ext text;
begin
  select e.external_id into ext
    from outbound_executions e join approvals a on a.id = e.approval_id where a.proposal_id = new.id;
  if new.kind = 'pagina.publicar' and ext is not null then
    insert into page_posts (external_id, message, published_at, proposal_id) values (ext, new.payload ->> 'message', now(), new.id)
    on conflict (external_id) do update set proposal_id = excluded.proposal_id;
  elsif new.kind = 'pagina.editar' then
    update page_posts set message = new.payload ->> 'message' where external_id = new.payload ->> 'target';
  elsif new.kind = 'pagina.borrar' then
    update page_posts set removed_at = now() where external_id = new.payload ->> 'target';
  elsif new.kind = 'pagina.responder' and ext is not null then
    insert into page_comments (external_id, post_external_id, parent_external_id, from_page, message, commented_at)
    select ext, c.post_external_id, c.external_id, true, new.payload ->> 'message', now()
      from page_comments c where c.external_id = new.payload ->> 'target'
    on conflict (external_id) do nothing;
  end if;
  return null;
end $$;
create trigger sync_page after update of state on action_proposals
  for each row when (new.state = 'executed' and old.state <> 'executed' and new.kind like 'pagina.%') execute function sync_page();

create function announce_page() returns trigger
language plpgsql set search_path = nexus, pg_temp as $$
begin
  perform pg_notify('nexus', 'pagina');
  return null;
end $$;
create trigger announce after insert or update on page_posts for each statement execute function announce_page();
create trigger announce after insert or update on page_comments for each statement execute function announce_page();

-- ─── Fusión de contactos ────────────────────────────────────────────────────
-- La ficha absorbida conserva sus datos; aquí queda lo necesario para volver atrás.

create table contact_merges (
  id            uuid primary key default gen_random_uuid(),
  from_contact  uuid not null references contacts(id),
  into_contact  uuid not null references contacts(id),
  channels      text[] not null,           -- los que aportó la absorbida
  before        jsonb not null,            -- la ficha que queda, antes
  after         jsonb not null,            -- y después de unir
  merged_by     uuid not null references users(id),
  merged_at     timestamptz not null default clock_timestamp(),
  undone_by     uuid references users(id),
  undone_at     timestamptz
);
create index on contact_merges (into_contact) where undone_at is null;

grant select on page_posts, page_comments, contact_merges to nexus_app;
grant insert, update on page_posts, page_comments, contact_merges to nexus_app;
