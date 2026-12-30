# 01 · Auditoría

Fecha: 30/12/2026. Base: `b4adcc0`. Se leyó el servidor completo y se compiló
el proyecto; la interfaz se revisó solo en estructura, acceso a la API y
compilación, no pantalla por pantalla.

## 1. Qué hay en el repositorio

| Rama | Contenido | Relación con Nexus Business AI |
|---|---|---|
| `feat/gestor-whatsapp-business` (principal) | Gestor de WhatsApp: Express + SQLite + React/Vite | **Es el punto de partida** |
| `feat/nexus-remote` | Nexus Remote: control remoto de un PC (Rust, Tauri) | Ninguna. Producto distinto con nombre parecido |
| `claude/sonda-windows` | Pruebas temporales de Nexus Remote | Ninguna |

- **No existía ningún documento, diagrama ni modelo de datos de Nexus Business
  AI** en ninguna rama. Los de esta carpeta son los primeros. Si hay una versión
  1 fuera del repositorio, debe aportarse para contrastarla.
- No hay rama `main`: la principal es una rama de función.

## 2. Distancia entre lo que hay y lo decidido

| Área | Hoy | Falta |
|---|---|---|
| Atención por WhatsApp | Recibe y envía texto, multimedia, plantillas, catálogo, reacciones; tiempo real | Aprobación, asignación a asesores, auditoría |
| Messenger y Pages | Nada | Todo |
| CRM y ventas | Contactos, notas y etiquetas | Oportunidades, embudo, tareas, ventas |
| Marketing y publicidad | Difusión manual por WhatsApp | Todo lo de D6 |
| Inteligencia artificial | Nada. Solo reglas por palabra clave | Todo |
| Configuración y seguridad | Una clave compartida | Usuarios, roles, permisos, auditoría |
| Dashboard | Un recuento de 7 días | Indicadores de los seis departamentos |
| Tecnología | Express, SQLite, Vite | NestJS, PostgreSQL, Next.js, Redis, workers |
| Calidad | Compila y pasa el control de tipos. **0 pruebas, sin integración continua, sin linter** | Pruebas y CI |

## 3. Hallazgos

**Reproducido** = comprobado ejecutando el servidor compilado, con las llamadas
a Meta simuladas. **Leído** = deducido del código.

### Bloqueantes: impiden usarlo con clientes reales

| Id | Hallazgo | Prueba | Dónde |
|---|---|---|---|
| A-01 | **Envía mensajes sin intervención humana.** Una regla de bienvenida respondió sola. Incumple D3 | Reproducido | `server/src/whatsapp/webhook.ts:159` |
| A-02 | **Se pierden mensajes de clientes sin número visible.** WhatsApp ya puede ocultar el teléfono y mandar solo un identificador (BSUID). El mensaje se descarta y a Meta se le responde «recibido». Se probó con un aviso sin el campo `from` | Reproducido | `webhook.ts:101` |
| A-03 | **Se pueden perder mensajes si algo falla.** Se confirma a Meta antes de guardar, y se marca como procesado antes de insertarlo: ni el reintento lo recupera | Leído | `webhook.ts:196`, `:102` |
| A-04 | **Un archivo malicioso puede robar el acceso.** Un documento HTML enviado por un cliente se abre como página del propio panel, donde está guardada la clave | Reproducido el servido como `text/html`, sin protección | `server/src/routes/conversations.ts:322`, `web/src/lib/api.ts:15` |
| A-05 | **Con la configuración de ejemplo, la API queda abierta** y acepta peticiones de cualquier web | Reproducido | `server/src/index.ts:19`, `:42` |
| A-06 | **No se sabe quién hizo qué.** Una clave única para todos, sin usuarios ni registro. Sin esto no puede haber aprobación humana verificable | Leído | `index.ts:41` |

### Importantes

| Id | Hallazgo | Prueba | Dónde |
|---|---|---|---|
| A-07 | «Bloquear» un contacto no impide escribirle | Reproducido | `is_blocked` nunca se consulta al enviar |
| A-08 | La difusión envía a toda la lista con un clic, sin consentimiento registrado, sin baja y dentro de la propia petición: si se corta, no se sabe a quién llegó | Leído | `server/src/routes/directory.ts:250` |
| A-09 | Un estado (entregado/leído) que llega antes que el identificador del mensaje se pierde para siempre | Reproducido | `webhook.ts:173`, `server/src/services/store.ts:175` |
| A-10 | La clave viaja en la dirección web, donde puede quedar en registros e historial | Leído | `index.ts:46`, `server/src/realtime/hub.ts:23` |
| A-11 | La versión de Meta configurada, v23.0, caducó el 09/06/2026 | Fuente oficial | `.env.example:24` |
| A-12 | Las llamadas a Meta no tienen tiempo límite ni reintentos | Leído | `server/src/whatsapp/client.ts:59` |
| A-13 | El código 131051 se interpreta como «ventana de 24 h cerrada», y significa «tipo de mensaje no admitido» | Fuente oficial | `client.ts:22` |
| A-14 | Borrar una conversación es definitivo e inmediato, sin rastro | Leído | `conversations.ts:156` |
| A-15 | Dependencias con avisos: `vite` (crítico, servidor de desarrollo), `ws` (alto), `semver` (moderado) | `npm audit` | `package-lock.json` |

No se modificó código: son defectos del sistema que se sustituye, y corregirlos
pertenece a fases no autorizadas. **Mientras tanto, no conviene exponer este
gestor a internet ni activar sus respuestas automáticas.**

## 4. Qué se aprovecha

El traslado es sobre el mismo repositorio. No conviven dos sistemas: cada pieza
antigua se borra en la fase que entrega su sustituta.

| Pieza actual | Destino | Fase |
|---|---|---|
| Firma HMAC del webhook, orden de estados | Se porta al módulo de Meta con pruebas | 3 |
| Cliente de WhatsApp (envío, multimedia, plantillas, catálogo) | Se porta, detrás de la pasarela de salida | 3 |
| Componentes React del chat | Se portan a Next.js | 3 |
| Reglas de respuesta automática | Se portan como generador de borradores | 3 |
| Contactos, etiquetas, notas | Se amplían dentro del CRM | 5 |
| Listas de difusión | Pasan a campañas de WhatsApp con consentimiento | 7 |
| Express, SQLite y Vite | Se retiran | 2–3 |

## 5. Cambios de Meta que afectan al diseño

Contrastado el 30/12/2026 con la documentación oficial de Meta (criterio 2.8).
Sustituye a la primera versión, que se basaba en resultados de buscador.

| Hecho confirmado | Efecto en el diseño |
|---|---|
| WhatsApp identifica al usuario con un BSUID, siempre presente. El teléfono (`from`, `wa_id`) puede faltar. El BSUID **cambia si la persona cambia de número** ([Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids)) | El teléfono deja de ser la clave del contacto, y un contacto puede acumular varios identificadores |
| Para escribir a un BSUID se usa el campo `recipient`. Los estados traen `recipient_user_id` y pueden omitir `recipient_id` | El envío y los estados no pueden depender del teléfono |
| Desde el 01/10/2026 **todos** los mensajes se cobran, también los de servicio. Hay 1.000 de servicio gratis al mes **por número de teléfono**, sin acumular ([Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/non-template-messages/)) | Responder también cuesta. El coste se registra por mensaje |
| Sin método de pago, al agotar el cupo gratuito Meta **deja de entregar** | Requisito previo a la fase 3 y aviso en el panel |
| No se cobra la ventana que abre un anuncio de clic a WhatsApp. Las tarifas pueden cambiar cada trimestre | Las tarifas son datos con fecha, no constantes del código |
| Messenger: ventana de 24 h, hasta 7 días desde un anuncio de clic a Messenger. `human_agent` da 7 días y exige revisión de la aplicación y negocio verificado ([Meta](https://developers.facebook.com/documentation/development/features-reference/human-agent)) | Las reglas de ventana son distintas por canal |
| Versión actual: v27.0, del 04/11/2026. v25.0 caduca el 23/02/2027; v24.0 y v23.0 ya caducaron ([Meta](https://developers.facebook.com/docs/graph-api/changelog/versions)) | Se empieza con v27.0, en un único lugar y con aviso de caducidad. Confirma A-11 |
| El error 131051 es «tipo de mensaje no admitido»; la ventana cerrada es 131047 | Confirma A-13 |
| Una cuenta publicitaria propia puede usarse con el acceso estándar, pero su nivel de uso es muy limitado y Meta lo describe como solo para desarrollo. El nivel completo exige 500 llamadas en 15 días con menos del 15 % de errores, y revisión ([Meta](https://developers.facebook.com/docs/marketing-api/get-started/authorization)) | **La fase 7 tiene más dependencia de Meta de lo previsto**: conviene pedir el nivel completo |
