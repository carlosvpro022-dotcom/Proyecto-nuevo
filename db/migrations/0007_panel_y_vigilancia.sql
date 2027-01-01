-- Panel general y vigilancia.
set local search_path = nexus, pg_temp;

-- Última señal de cada tarea que puede pararse sin que nadie lo note.
create table system_marks (
  name    text primary key check (name in ('worker', 'credenciales', 'copia')),
  at      timestamptz not null default now(),
  detail  jsonb not null default '{}'
);

-- Las sesiones abiertas antes de recuperar el acceso dejan de servir.
alter table users add column access_since timestamptz;

create index on jobs_outbox (failed_at) where failed_at is not null;

grant select, insert, update on system_marks to nexus_app;
