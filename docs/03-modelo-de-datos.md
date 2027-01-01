# 03 · Modelo de datos

PostgreSQL. Es el modelo lógico de referencia; las migraciones se escriben en
cada fase. Nombres en inglés, como el código actual.

## 1. Convenciones

- Claves `uuid`; fechas `timestamptz` en UTC; dinero en enteros de unidad mínima
  (`_minor`) con su moneda. Nunca decimales flotantes.
  El peso colombiano va **sin decimales**, como en la publicidad de Meta.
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
  messages }o--o| files : "adjunta"
  pipeline_stages ||--o{ opportunities : "sitúa"
  opportunities ||--|{ opportunity_events : "registra"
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
  strategies ||--o{ strategy_versions : "guarda"
  strategies |o--o{ ad_campaigns : "orienta"
  audiences ||--o{ ad_campaigns : "segmenta"
  ad_campaigns ||--|{ ads : "contiene"
  creatives ||--o{ ads : "se muestra en"
  ads |o--o{ ad_insights_daily : "mide"
  ads |o--o{ attribution_touches : "origina"
  ad_campaigns |o--o{ ad_recommendations : "recibe"
  contacts ||--o{ attribution_touches : "llega por"
  page_posts ||--o{ page_comments : "recibe"
  message_campaigns ||--|{ message_campaign_recipients : "se dirige a"

  ad_campaigns {
    text external_id UK "vacío hasta crearse en Meta"
    text adset_external_id "un conjunto por campaña"
    bigint budget_minor "total, con fecha de fin"
    text_array placements "solo Facebook"
    jsonb expected "lo aprobado"
    jsonb observed "lo que dice Meta"
    jsonb drift "en qué difieren"
  }
  attribution_touches {
    text message_ref UK "el mensaje que lo trajo"
    text ad_external_id
    text click_id "ctwa_clid"
    timestamptz occurred_at
  }
```

La venta no guarda su anuncio: se calcula al leer, con el último en los 90 días anteriores
(`ad_touch`). Así una corrección o una unión de fichas cambia el resultado sin rehacer nada.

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

Está en [`db/migrations/0001_cimientos.sql`](../db/migrations/0001_cimientos.sql),
que es la única fuente; aquí se resume. Lo impone PostgreSQL con disparadores,
aunque el código de la aplicación falle.

| Regla | Cómo |
|---|---|
| Sin aprobación no hay ejecución | `outbound_executions.approval_id` obligatorio y comprobado al insertar |
| Una aprobación, una ejecución | `approval_id` único |
| Se aprueba un contenido exacto | Huella SHA-256 del tipo, resumen, contenido, gasto máximo y moneda; la calcula la base de datos |
| Una propuesta pedida no se edita | Inmutable, incluida su caducidad, en cuanto deja de ser borrador |
| No se saltan estados | Solo las transiciones del diagrama de [02 §3](02-arquitectura.md) |
| La parada de emergencia manda | Se comprueba, con bloqueo, al insertar la ejecución |
| El rastro no se reescribe | El usuario `nexus_app` no puede borrar ninguna fila ni modificar aprobaciones o auditoría |
| Lo comercial exige permiso | Una plantilla que no sea de servicio no sale sin permiso anotado, ni después de una baja. Se comprueba al ejecutar, con el contacto bloqueado |
| Los topes de publicidad mandan | Se comprueban al aprobar y al ejecutar, con la fila de topes bloqueada. Sin topes no se aprueba |
| Un envío a varios es una aprobación | Cada mensaje cuelga de ella y solo entra si la persona está en la lista aprobada y el texto es el aprobado |
| Única excepción: datos personales | `erase_contact` vacía el contenido de las propuestas **cerradas** de una persona. Quedan la huella de lo aprobado, quién y cuándo. No funciona con un envío a medias o dudoso |

Los siete casos que debe superar en CI (`apps/server/test/lock.test.ts`): sin
aprobación, aún pendiente, caducada, otro contenido, segunda vez, editar una
pendiente, y el caso válido. Se añaden: 50 ejecuciones simultáneas, saltos de
estado, parada de emergencia y permisos del usuario de la aplicación.

## 4. Diccionario

| Tabla | Contenido | Restricción destacada |
|---|---|---|
| `users` | Personas, rol, estado | Vinculada al inicio de sesión de Supabase. Una sesión anterior a `access_since` no vale |
| `business_profile` | Datos del negocio, zona horaria, moneda | Una sola fila |
| `spend_limits` | Topes de IA (mes) y de publicidad (campaña, mes y día) | Solo los cambia el propietario |
| `system_flags` | Parada de emergencia, funciones activas | Cada cambio se audita |
| `system_marks` | Última señal del worker, de las credenciales y de la copia | Una fila por cada una. Nunca guarda una credencial |
| `audit_log` | Quién, qué, cuándo, antes y después | Solo inserción |
| `contacts` | Persona: nombre, notas, bloqueo | Fusionable si llega por dos canales |
| `contact_identities` | Identificador por canal | Única por `(channel, external_id)` |
| `consents` | Permiso o baja de promociones, por canal, con origen y prueba | Solo inserción; la última fila manda |
| `labels`, `contact_labels` | Etiquetas | Se conservan las actuales |
| `conversations`, `messages` | Bandeja única | Mensaje saliente exige ejecución aprobada |
| `message_status_events` | Estados recibidos | Se guardan aunque el mensaje aún no exista (A-09) |
| `files` | Adjuntos en almacén privado | Tipo comprobado, no declarado |
| `draft_rules`, `rule_firings` | Antiguas respuestas automáticas y cuándo actuaron | Solo generan propuestas |
| `meta_cache` | Copia de plantillas, catálogo y estado del número | La escribe solo el worker |
| `pipeline_stages`, `opportunities` | Embudo de ventas | Motivo obligatorio al perder. Una etapa se retira, no se borra |
| `opportunity_events` | Cada cambio de etapa o de estado, con fecha y persona | La escribe un disparador; no se modifica |
| `tasks` | Seguimientos con responsable y fecha | «Vencida» se calcula al leer |
| `products` | Catálogo propio | |
| `sales`, `sale_items` | Ventas cerradas | El importe es la suma de sus líneas y no se modifica. Anular no borra |
| `strategies`, `strategy_versions` | Estrategia comercial versionada | Un disparador guarda cada versión |
| `audiences`, `creatives` | Públicos y piezas | Se retiran, no se borran |
| `meta_lookups` | Consultas a las listas y al alcance de Meta | Las contesta el worker |
| `ad_campaigns`, `ads` | Lo aprobado, lo que hay en Meta y en qué difieren | Lista cerrada de ubicaciones de Facebook. Solo se borra un borrador |
| `ad_insights_daily`, `ad_account_daily` | Resultados por anuncio y día, y total de la cuenta | Única por día; se actualiza |
| `ad_recommendations` | Recomendaciones de reglas y de la IA | No cabe una sin datos, motivo y efecto |
| `attribution_touches` | Desde qué anuncio escribió cada persona | Única por mensaje. Al borrar a la persona queda solo el anuncio y la fecha |
| `page_posts`, `page_comments` | Copia local de la página de Facebook | Lo que se publica, cambia, borra o responde es siempre una propuesta |
| `contact_merges` | Uniones de fichas de dos canales, con el antes y el después | Se pueden deshacer |
| `message_campaigns`, `message_campaign_recipients` | Envíos por WhatsApp a varios | Lista cerrada al aprobar; estado por destinatario; se puede reanudar |
| `action_proposals`, `approvals`, `outbound_executions` | §3 | §3 |
| `ai_settings` | Encendida, modelo y qué se hace solo | Una sola fila; nace apagada |
| `ai_runs` | Cada ejecución: motivo, consumo, coste y fuentes | Una en espera por conversación y tarea. Solo empieza si cabe en el tope |
| `prompt_versions` | Instrucciones exactas de cada ejecución | Solo inserción |
| `knowledge_items` | Lo que la IA puede dar por cierto | Lo escribe el propietario |
| `ai_cases` | Conversaciones anonimizadas para evaluar | Se borran con la persona de la que salieron |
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

No hay migrador: el propietario confirmó el 30/12/2026 que no hay datos que conservar (P2).
