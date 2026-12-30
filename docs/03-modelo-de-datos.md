# 03 · Modelo de datos

PostgreSQL. Es el modelo lógico de referencia; las migraciones se escriben en
cada fase. Nombres en inglés, como el código actual.

## 1. Convenciones

- Claves `uuid`; fechas `timestamptz` en UTC; dinero en enteros de unidad mínima
  (`_minor`) con su moneda. Nunca decimales flotantes.
- **Un solo negocio:** no existe `tenant_id`. `business_profile` admite una fila.
- **Sin Instagram:** `channel` solo admite `whatsapp` y `messenger`.
- Un esquema de PostgreSQL no expuesto por la API pública de Supabase.
- Las conversaciones se archivan; borrar datos personales es una operación aparte
  y registrada.

## 2. Relaciones

### Atención, CRM y ventas

```mermaid
erDiagram
  contacts ||--o{ contact_identities : "se identifica por"
  contacts ||--o{ consents : "otorga"
  contacts ||--o{ conversations : "mantiene"
  contacts ||--o{ opportunities : "genera"
  contacts }o--o{ labels : "clasificado con"
  conversations ||--o{ messages : "contiene"
  users |o--o{ conversations : "atiende"
  messages ||--o{ message_status_events : "registra"
  messages ||--o{ media_files : "adjunta"
  pipeline_stages ||--o{ opportunities : "sitúa"
  opportunities ||--o{ tasks : "requiere"
  opportunities ||--o{ sales : "cierra en"
  products |o--o{ sale_items : "vendido en"
  sales ||--|{ sale_items : "detalla"

  contact_identities {
    uuid contact_id FK
    text channel "whatsapp o messenger"
    text external_id "BSUID o PSID, único por canal"
    text phone "opcional"
  }
  conversations {
    uuid contact_id FK
    text channel
    uuid assigned_to FK
    timestamptz last_inbound_at "base de la ventana"
    text status
  }
  messages {
    uuid conversation_id FK
    text external_id UK
    text direction
    text body
    text status
    uuid execution_id FK "obligatorio si es saliente"
    bigint cost_minor
  }
```

### Marketing, publicidad y atribución

```mermaid
erDiagram
  strategies ||--o{ ad_campaigns : "orienta"
  audiences ||--o{ ad_sets : "segmenta"
  ad_campaigns ||--|{ ad_sets : "agrupa"
  ad_sets ||--|{ ads : "contiene"
  creatives ||--o{ ads : "se muestra en"
  ads ||--o{ ad_insights_daily : "mide"
  ads |o--o{ attribution_touches : "origina"
  contacts ||--o{ attribution_touches : "llega por"
  opportunities |o--o{ attribution_touches : "se vincula a"
  sales ||--o{ sale_attributions : "se atribuye"
  attribution_touches ||--o{ sale_attributions : "aporta"
  page_posts ||--o{ page_comments : "recibe"
  message_campaigns ||--|{ message_campaign_recipients : "se dirige a"

  ad_campaigns {
    text external_id UK "vacío hasta crearse en Meta"
    text objective
    bigint daily_budget_minor
    text desired_state
    text remote_state "lo que dice Meta"
  }
  ad_sets {
    jsonb targeting
    text_array placements "sin instagram"
  }
  attribution_touches {
    text source "anuncio, publicación, orgánico, manual"
    text click_id "ctwa_clid"
    timestamptz occurred_at
  }
```

### Aprobación, IA y seguridad

```mermaid
erDiagram
  users ||--o{ approvals : "decide"
  action_proposals ||--o| approvals : "recibe"
  approvals ||--o| outbound_executions : "autoriza"
  ai_runs |o--o{ action_proposals : "propone"
  prompt_versions ||--o{ ai_runs : "guía"
  users ||--o{ audit_log : "actúa"
  webhook_events ||--o{ jobs_outbox : "genera"
  action_proposals ||--o{ jobs_outbox : "genera"
```

## 3. Candado de aprobación

Este SQL se ejecutó en PostgreSQL 16 el 30/12/2026. **Rechazó** ejecutar sin
aprobación, con la propuesta aún pendiente, caducada, con otro contenido y por
segunda vez, y también editar una propuesta pendiente. **Aceptó** solo el caso
válido. No se probaron ejecuciones simultáneas: queda para la fase 2.

```sql
create type action_state as enum ('draft','pending','approved','executing','executed','failed','unknown','rejected','expired','cancelled');

create table action_proposals (
  id            uuid primary key default gen_random_uuid(),
  kind          text not null,
  origin        text not null check (origin in ('human','ai','rule')),
  payload       jsonb not null,
  payload_hash  text not null,             -- la calcula el disparador, nunca la aplicación
  max_spend_minor bigint check (max_spend_minor >= 0),
  currency      char(3),
  state         action_state not null default 'draft',
  created_by    uuid,
  expires_at    timestamptz not null,
  created_at    timestamptz not null default now()
);

create table approvals (
  id            uuid primary key default gen_random_uuid(),
  proposal_id   uuid not null unique references action_proposals(id),
  approved_hash text not null,
  approved_by   uuid not null,             -- siempre una persona (users.id)
  approved_at   timestamptz not null default now()
);

create table outbound_executions (
  id            uuid primary key default gen_random_uuid(),
  approval_id   uuid not null unique references approvals(id),   -- sin aprobación no hay fila; una aprobación, un uso
  external_id   text,
  started_at    timestamptz not null default now(),
  finished_at   timestamptz
);

-- Calcula la huella e impide cambiar el contenido en cuanto se pide aprobación.
create function freeze_payload() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and old.state <> 'draft' and (new.payload, new.kind, new.max_spend_minor, new.currency, new.expires_at)
     is distinct from (old.payload, old.kind, old.max_spend_minor, old.currency, old.expires_at) then
    raise exception 'propuesta inmutable: crea una nueva';
  end if;
  new.payload_hash := encode(sha256(convert_to(new.payload::text, 'UTF8')), 'hex');
  return new;
end $$;
create trigger t_freeze before insert or update on action_proposals for each row execute function freeze_payload();

-- La ejecución exige propuesta aprobada, vigente y con el mismo contenido.
create function guard_execution() returns trigger language plpgsql as $$
declare ok boolean;
begin
  select p.state = 'approved' and p.expires_at > now() and a.approved_hash = p.payload_hash
    into ok
    from approvals a join action_proposals p on p.id = a.proposal_id
   where a.id = new.approval_id
     for update of p;
  if ok is not true then raise exception 'ejecución sin aprobación válida'; end if;
  return new;
end $$;
create trigger t_guard before insert on outbound_executions for each row execute function guard_execution();
```

En la migración real se añaden: la clave foránea de `approved_by` a `users`, un
usuario de base de datos del servidor sin permiso para borrar ni alterar estas
tablas, y las transiciones de estado permitidas.

## 4. Diccionario

| Tabla | Contenido | Restricción destacada |
|---|---|---|
| `users` | Personas, rol, estado | Vinculada al inicio de sesión de Supabase |
| `business_profile` | Datos del negocio, zona horaria, moneda | Una sola fila |
| `spend_limits` | Topes diario, mensual y por campaña; tope de IA | Solo los cambia el propietario |
| `system_flags` | Parada de emergencia, funciones activas | Cada cambio se audita |
| `audit_log` | Quién, qué, cuándo, antes y después | Solo inserción |
| `contacts` | Persona: nombre, notas, bloqueo | Fusionable si llega por dos canales |
| `contact_identities` | Identificador por canal | Única por `(channel, external_id)` |
| `consents` | Permiso o baja, por canal y finalidad, con origen | La última fila manda |
| `labels`, `contact_labels` | Etiquetas | Se conservan las actuales |
| `conversations`, `messages` | Bandeja única | Mensaje saliente exige ejecución aprobada |
| `message_status_events` | Estados recibidos | Se guardan aunque el mensaje aún no exista (A-09) |
| `media_files` | Adjuntos en almacén privado | Tipo comprobado, no declarado |
| `draft_rules` | Antiguas respuestas automáticas | Solo generan propuestas |
| `pipeline_stages`, `opportunities` | Embudo de ventas | Motivo obligatorio al perder |
| `tasks` | Seguimientos con responsable y fecha | |
| `products` | Catálogo propio | |
| `sales`, `sale_items` | Ventas cerradas | Anular no borra |
| `strategies` | Estrategia comercial versionada | |
| `audiences`, `creatives` | Públicos y piezas | |
| `ad_campaigns`, `ad_sets`, `ads` | Copia local de Meta y estado deseado | Rechaza ubicación `instagram` |
| `ad_insights_daily` | Resultados por anuncio y día | Única por anuncio y día; se actualiza |
| `attribution_touches`, `sale_attributions` | Origen y reparto de ventas | La suma por venta no supera el 100 % |
| `page_posts`, `page_comments` | Página de Facebook | |
| `message_campaigns`, `message_campaign_recipients` | Envíos por WhatsApp a varios | Estado por destinatario; se puede reanudar |
| `action_proposals`, `approvals`, `outbound_executions` | §3 | §3 |
| `ai_runs`, `prompt_versions`, `knowledge_items` | Actividad, instrucciones y conocimiento de la IA | |
| `webhook_events` | Evento original de Meta | Único por huella; se depura por plazo |
| `jobs_outbox` | Trabajos por encolar | Se escribe en la misma transacción que el dato |

En un envío a varios destinatarios, la propuesta contiene la lista congelada y
una sola aprobación la cubre; cada destinatario lleva su propio estado.

## 5. Datos actuales

| SQLite | PostgreSQL |
|---|---|
| `contacts.wa_id` | `contacts` + `contact_identities` (el número pasa a `phone`) |
| `conversations`, `messages` | Mismas tablas. Los salientes antiguos se marcan como históricos, sin aprobación ficticia |
| `labels`, `contact_labels` | Iguales |
| `auto_replies` | `draft_rules`, desactivadas |
| `broadcast_lists`, `broadcast_members` | Lista guardada. **No** implica consentimiento |
| `processed_events`, `settings` | No se migran |

Solo se escribe el migrador si hay datos reales que conservar (pregunta P2 del plan).
