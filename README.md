# Nexus Business AI

Plataforma privada para administrar un único negocio, con aprobación humana
obligatoria. Decisiones, arquitectura, plan y estado de cada fase: [`docs/`](docs/README.md).

## Ponerlo en marcha en local

Requiere Node 22 y Docker.

```bash
npm ci
npm run claves:local     # crea infra/.env con claves propias de este equipo
npm run servicios        # PostgreSQL, Redis, identidad y archivos de Supabase
npm run build
npm run migrar
npm run crear-propietario -- tu@correo.com "Tu nombre"   # imprime tu enlace de acceso
```

Después, en tres terminales, `npm run start:api`, `npm run start:worker` y
`npm run start:web`, y abre el enlace.

Comprobaciones: `npm run typecheck`, `npm run lint`, `npm test`, `npm run e2e` y
`npm run ensayo:copias` (necesita `pg_dump` 17).

Publicar, copias y restauración: [`docs/12`](docs/12-puesta-en-produccion.md). Uso diario:
[`docs/13`](docs/13-guia-de-uso.md).

## Conectar WhatsApp

Sin estos datos la plataforma funciona, pero no recibe ni envía nada. En
[developers.facebook.com](https://developers.facebook.com/apps), una aplicación de tipo
Business con el producto WhatsApp da estos datos. Los tres primeros valen también para Facebook:

| Variable | Dónde está | Quién la necesita |
|---|---|---|
| `META_APP_ID` | Configuración de la app → Básica | Solo el worker: avisa antes de que caduque una credencial |
| `META_APP_SECRET` | Configuración de la app → Básica | La API y el worker |
| `META_VERIFY_TOKEN` | La inventas tú: un texto largo al azar | Solo la API |
| `WHATSAPP_ACCESS_TOKEN` | Usuario del sistema, sin caducidad | **Solo el worker** |
| `WHATSAPP_PHONE_NUMBER_ID` | WhatsApp → API Setup (no es el teléfono) | Solo el worker |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | WhatsApp → API Setup | Solo el worker |

En local van todas en `infra/.env`. En producción, cada proceso recibe solo las suyas: la
API no arranca si encuentra la credencial de envío. Fuera de producción el worker solo escribe a los
números de `DESTINOS_DE_PRUEBA`.

Permisos de la credencial: `whatsapp_business_messaging`, `whatsapp_business_management` y,
para el catálogo, `catalog_management`.

En Meta, WhatsApp → Configuration → Webhook: dirección
`https://TU-DOMINIO/api/webhooks/whatsapp`, el texto de `META_VERIFY_TOKEN` y los campos
`messages` y `user_preferences` (las bajas que el cliente pide desde WhatsApp).

| Síntoma | Causa habitual |
|---|---|
| Meta no verifica la dirección | `META_VERIFY_TOKEN` distinto o sin HTTPS público |
| Los avisos reciben un 401 | `META_APP_SECRET` no es el de esa aplicación |
| Fuera de 24 h no deja escribir | Regla de WhatsApp: hay que usar una plantilla aprobada |
| No salen plantillas o catálogo | Falta un permiso de la credencial, o el catálogo no está unido a la cuenta |

WhatsApp no ofrece grupos ni historial anterior a la conexión. Usar a la vez el mismo número en
WhatsApp Business del móvil solo es posible por el alta especial de Meta («coexistencia»), que
esta versión no cubre: antes de conectar un número en uso, compruébalo.

## Conectar la inteligencia artificial

`ANTHROPIC_API_KEY`, de una cuenta en [platform.claude.com](https://platform.claude.com), **solo para
el worker**: en producción la API no arranca si la encuentra. Conviene fijar también allí un límite de gasto.

Después, en Inteligencia artificial: primero el conocimiento, luego la evaluación y, en Ajustes, el
tope mensual y el interruptor. Sin credencial, sin tope o apagada, todo lo demás funciona igual.

## Importar contactos

En Contactos → Importar, un CSV cuya primera fila tenga la columna «Teléfono» y, si se quiere,
«Nombre» y «Notas». Los que ya existen no se tocan y nadie queda con permiso para promociones.

## Conectar Messenger y la página de Facebook

| Variable | Dónde está | Quién la necesita |
|---|---|---|
| `FACEBOOK_PAGE_ID` | Página → Información → Transparencia | Solo el worker |
| `FACEBOOK_PAGE_ACCESS_TOKEN` | Credencial de la página, de un usuario del sistema | **Solo el worker** |

Permisos: `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`,
`pages_read_user_content`, `pages_manage_posts`, `pages_manage_engagement` y `pages_show_list`.
Para atender a cualquier persona, y no solo a quien administra la aplicación, Meta tiene que
revisarlos.

Webhook de tipo Page: dirección `https://TU-DOMINIO/api/webhooks/facebook`, el mismo
`META_VERIFY_TOKEN` y los campos `messages`, `message_echoes`, `message_deliveries`,
`message_reads`, `message_reactions`, `messaging_postbacks`, `messaging_referrals` (de qué anuncio
viene alguien) y `feed`. Después hay que suscribir la
página a la aplicación (`POST /{página}/subscribed_apps` con esos campos).

Responder en Messenger entre 24 h y 7 días exige que Meta conceda «Human Agent». Cuando lo haga,
el propietario lo marca en Marketing y publicidad → Página.

## Conectar la cuenta publicitaria

Necesita antes la página. Sin estos datos se preparan estrategias y anuncios, pero no campañas.

| Variable | Dónde está | Quién la necesita |
|---|---|---|
| `META_AD_ACCOUNT_ID` | Administrador de anuncios → Configuración: solo las cifras | Solo el worker |
| `META_ADS_ACCESS_TOKEN` | Usuario del sistema con acceso a la cuenta y a la página | **Solo el worker** |

Permisos: `ads_management` y `ads_read`. La cuenta tiene que estar en la moneda y la zona horaria del
negocio, con un método de pago. Conviene fijar en Meta un límite de gasto de la cuenta: es la única
protección frente a lo que se haga allí directamente.

Después, en Marketing y publicidad, el propietario fija los tres topes. Sin ellos no se crea ni se
activa nada.
