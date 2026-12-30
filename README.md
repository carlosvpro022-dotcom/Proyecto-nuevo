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

Comprobaciones: `npm run typecheck`, `npm run lint`, `npm test`, `npm run e2e`.

## Conectar WhatsApp

Sin estos datos la plataforma funciona, pero no recibe ni envía nada. En
[developers.facebook.com](https://developers.facebook.com/apps), una aplicación de tipo
Business con el producto WhatsApp da los cinco:

| Variable | Dónde está | Quién la necesita |
|---|---|---|
| `WHATSAPP_APP_SECRET` | Configuración de la app → Básica | Solo la API |
| `WHATSAPP_VERIFY_TOKEN` | La inventas tú: un texto largo al azar | Solo la API |
| `WHATSAPP_ACCESS_TOKEN` | Usuario del sistema, sin caducidad | **Solo el worker** |
| `WHATSAPP_PHONE_NUMBER_ID` | WhatsApp → API Setup (no es el teléfono) | Solo el worker |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | WhatsApp → API Setup | Solo el worker |

En local van todas en `infra/.env`. En producción, cada proceso recibe solo las suyas: la
API no arranca si encuentra la credencial de envío.

Permisos de la credencial: `whatsapp_business_messaging`, `whatsapp_business_management` y,
para el catálogo, `catalog_management`.

En Meta, WhatsApp → Configuration → Webhook: dirección
`https://TU-DOMINIO/api/webhooks/whatsapp`, el texto de `WHATSAPP_VERIFY_TOKEN` y el campo
`messages`.

| Síntoma | Causa habitual |
|---|---|
| Meta no verifica la dirección | `WHATSAPP_VERIFY_TOKEN` distinto o sin HTTPS público |
| Los avisos reciben un 401 | `WHATSAPP_APP_SECRET` no es el de esa aplicación |
| Fuera de 24 h no deja escribir | Regla de WhatsApp: hay que usar una plantilla aprobada |
| No salen plantillas o catálogo | Falta un permiso de la credencial, o el catálogo no está unido a la cuenta |

WhatsApp no ofrece grupos ni historial anterior a la conexión, y el número no puede estar a la
vez en la aplicación normal.
