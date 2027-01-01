# 02 · Arquitectura

## 1. Vista general

Un solo repositorio y **un solo código de servidor**, que arranca en dos modos:
`api` (atiende a personas y a Meta) y `worker` (tareas asíncronas). Los workers
son procesos independientes, no microservicios: comparten módulos y base de datos.

```mermaid
flowchart LR
  P["Equipo del negocio"] --> W["apps/web<br/>Next.js"]
  W -->|"HTTPS y avisos en directo"| A["apps/server · modo api<br/>NestJS"]
  M["Meta<br/>WhatsApp · Messenger · Pages · Ads"] -->|"webhooks firmados"| A
  A --> DB[("PostgreSQL<br/>Supabase")]
  A --> R[("Redis<br/>BullMQ")]
  R --> K["apps/server · modo worker<br/>NestJS"]
  K --> DB
  K -->|"lectura, y escritura solo con aprobación"| M
  K --> C["Anthropic API"]
  K --> S[("Supabase Storage<br/>archivos privados")]
```

```
apps/web        Next.js: interfaz de los seis departamentos
apps/server     NestJS: src/modules/*, main.api.ts, main.worker.ts
packages/contracts   Esquemas y tipos compartidos (Zod)
db/migrations   Migraciones SQL versionadas
docs/           Esta documentación
```

| Elección | Motivo |
|---|---|
| La web no accede a la base de datos: todo pasa por NestJS | Un único lugar para permisos, aprobación y auditoría |
| Supabase aporta PostgreSQL, inicio de sesión y archivos privados | Evita construirlos. No se usan sus funciones ni su tiempo real, para no repartir la lógica |
| Supabase con esquema no expuesto y acceso directo denegado | Aunque se filtre la clave pública, no hay datos accesibles |
| Redis/BullMQ solo para colas y avisos entre procesos | La verdad está en PostgreSQL: si Redis se pierde, los trabajos se reconstruyen |
| Sin tabla de empresas ni `tenant_id` | D1. Las ampliaciones se hacen añadiendo módulos |

## 2. Módulos

Cada módulo es dueño de sus tablas; los demás lo usan por su interfaz pública.

| Módulo | Departamento (D4) | Responsabilidad |
|---|---|---|
| `dashboard` | Dashboard general | Indicadores y pendientes. Solo lectura |
| `conversations` | Atención y conversaciones | Contactos y bandeja única de WhatsApp y Messenger, asignación, ventanas |
| `crm` | CRM y ventas | Embudo, oportunidades, tareas, productos, ventas, permisos, importación y datos personales |
| `marketing` | Marketing y publicidad | Públicos, estrategia, creatividades, publicaciones, campañas, analítica, atribución |
| `ai` | Inteligencia artificial | Tareas de Claude, instrucciones versionadas, conocimiento, gasto |
| `settings` | Configuración y seguridad | Usuarios, roles, perfil del negocio, límites, parada de emergencia |
| `approvals` | Transversal | Propuestas, aprobaciones, ejecuciones. **Única vía de salida** |
| `files` | Transversal | Adjuntos en el almacén privado |
| `outbound` | Transversal | Pasarela: **único código que escribe en Meta** |
| `meta` | Transversal | Webhooks y lectura de Graph API |
| `alerts` | Transversal | Avisos de funcionamiento y la dirección que mira el vigilante externo. Solo lectura, salvo reintentar trabajos |
| `audit` | Transversal | Registro inalterable de acciones |

```mermaid
flowchart TB
  D["dashboard"] -.->|"lee"| CV & CRM & MK
  CV["conversations"] --> AP["approvals"]
  CRM["crm"] --> AP
  MK["marketing"] --> AP
  AI["ai"] -->|"solo propone"| AP
  AP -->|"ejecuta lo aprobado"| OU["outbound"]
  ME["meta"] -->|"mensajes entrantes"| CV
  ST["settings"] -->|"permisos y límites"| AP
  AP --> AU["audit"]
```

## 3. Aprobación humana

### Qué la requiere

| Operación | Quién aprueba |
|---|---|
| Mensaje escrito por un asesor | El propio asesor, al pulsar «Enviar» (I1) |
| Mensaje redactado por IA o por una regla | Asesor asignado o superior |
| Envío a varios destinatarios | Propietario o marketing, viendo destinatarios, exclusiones y coste estimado |
| Publicar, editar o borrar en la página de Facebook; responder comentarios | Propietario o marketing |
| Crear, activar, pausar o cambiar campañas, públicos o presupuestos en Meta | **Solo el propietario** |
| Enviar ventas a Meta para medición | Propietario (I5) |
| Leer, analizar, investigar y redactar internamente | Nadie: no sale del sistema |

La confirmación de lectura solo se envía cuando una persona abre la conversación.
La opción actual de marcar como leído automáticamente desaparece.

### Ciclo de una operación

```mermaid
stateDiagram-v2
  [*] --> draft: IA, regla o persona
  draft --> pending: solicitar aprobación
  pending --> approved: una persona aprueba
  pending --> rejected: una persona rechaza
  pending --> expired: vence
  approved --> expired: vence
  approved --> cancelled: se revoca antes de ejecutar
  approved --> executing: el worker la toma
  executing --> executed: Meta confirma
  executing --> failed: Meta rechaza
  executing --> unknown: sin respuesta de Meta
  unknown --> executed: comprobado en Meta
  unknown --> failed: comprobado en Meta
  rejected --> [*]
  expired --> [*]
  cancelled --> [*]
  executed --> [*]
  failed --> [*]
```

### Garantías

1. **Se aprueba un contenido exacto.** La aprobación guarda la huella de lo que
   la persona vio. Cambiar una coma obliga a aprobar de nuevo.
2. **Una aprobación sirve una vez** y caduca.
3. **La base de datos lo impone**, no solo el código
   ([03 §3](03-modelo-de-datos.md)): sin aprobación válida no hay ejecución.
4. **Solo el worker tiene los permisos de escritura de Meta**, y solo una clase
   los usa. Una prueba de CI falla si otro módulo llama a Meta para escribir.
5. **Claude no tiene herramientas que ejecuten nada.** Solo puede buscar en la
   web, y solo al investigar. No puede aprobar.
6. **Se comprueba de nuevo al ejecutar**: ventana de mensajes, bloqueo, baja,
   topes de gasto y estado real de la campaña.
7. **Un resultado dudoso no se repite.** Si Meta no contesta, queda en `unknown`
   hasta comprobarlo: es preferible revisar a enviar o gastar dos veces.
8. **Parada de emergencia**: el propietario detiene todas las salidas. Lo aprobado
   que aún no ha salido se cancela, y mientras dura no se puede aprobar: reanudar
   no suelta nada acumulado. No pausa las campañas ya activas en Meta; eso
   se hace en el administrador de anuncios mientras dura, y la pantalla lo advierte.

```mermaid
sequenceDiagram
  participant C as Cliente
  participant M as Meta
  participant A as API
  participant K as Worker
  participant IA as Claude
  participant H as Asesor
  C->>M: mensaje
  M->>A: webhook firmado
  A->>A: guarda el evento original
  A-->>M: 200
  A->>K: encola
  K->>IA: contexto mínimo necesario
  IA-->>K: borrador
  K->>H: propuesta pendiente
  H->>A: revisa, edita y aprueba
  A->>K: encola la ejecución
  K->>K: valida aprobación, ventana y bloqueo
  K->>M: envía
  M-->>A: entregado y leído
```

## 4. Integraciones con Meta

| Canal | Entrada | Salida | Regla principal |
|---|---|---|---|
| WhatsApp Cloud API | Mensajes y estados | Mensajes, plantillas, catálogo | Fuera de 24 h, solo plantillas aprobadas |
| Messenger | Mensajes, entregas, lecturas | Mensajes | 24 h; hasta 7 días con `HUMAN_AGENT`, si Meta lo concede |
| Facebook Pages | Comentarios | Publicaciones y respuestas | Requiere permisos de página |
| Marketing API | Estructura y resultados | Campañas, conjuntos y anuncios | Todo se crea **en pausa**; activar es otra aprobación |

- **Webhooks:** se valida la firma, se guarda el evento original y solo entonces
  se responde 200. El proceso posterior es repetible sin duplicar (corrige A-03 y A-09).
- **Contactos:** se identifican por canal e identificador externo; el teléfono es
  un dato opcional (corrige A-02).
- **Instagram:** no hay módulo, permisos ni tablas. Los anuncios fijan ubicaciones
  sin Instagram, y la validación rechaza cualquier propuesta que lo incluya.

### Trámites que dependen de terceros

Son el principal riesgo de calendario y no dependen del desarrollo: verificación
del negocio en Meta, revisión de la aplicación (en particular la mensajería de
Messenger con el público general), alta del número de WhatsApp y aprobación de
plantillas. Deben iniciarse ya. WhatsApp necesita además un método de pago:
sin él, Meta deja de entregar al agotar el cupo gratuito.

## 5. Publicidad

| Requisito (D6) | Cómo se cubre |
|---|---|
| Investigación de públicos | Claude cruza clientes y ventas propias, datos de Meta y búsqueda web citando fuentes |
| Segmentación | Públicos guardados con estimación de alcance. No se suben listas de clientes |
| Estrategia comercial | Documento versionado: objetivo, oferta, público, mensaje, presupuesto y métrica de éxito |
| Creatividades | Textos por IA e imágenes subidas por el equipo. Generar imágenes y el vídeo no están incluidos |
| Campañas | Borrador → aprobación → creada en pausa → aprobación → activa |
| Presupuestos | Topes por día, mes y campaña. Cuenta lo que se puede gastar, no solo lo gastado. Superarlos bloquea la propuesta, aunque se intente aprobar. El diario es una media: Meta reparte el total |
| Analítica | Lectura periódica de resultados; se conserva el histórico |
| Atribución | Del anuncio que originó la conversación a la oportunidad y la venta. Lo que no tenga origen conocido se muestra como «sin atribuir» |
| Optimización | Recomendaciones con datos, motivo y efecto esperado. Nunca se aplican solas |

Si el negocio ofrece crédito, empleo o vivienda, Meta limita la segmentación de
esos anuncios. La categoría de productos financieros viene marcada en cada campaña.

Lo que se cambie directamente en Meta se detecta al leerlo y se enseña junto a lo aprobado. Hasta
resolverlo, esa campaña no se activa ni se cambia desde aquí.

## 6. Inteligencia artificial

- Llamadas directas a la Anthropic API desde el worker; modelo configurable.
  No se usa una plataforma de agentes externa: el control de la aprobación y los
  datos queda en el sistema.
- Tareas cerradas con salida validada. Hechas: resumir y clasificar, y redactar
  respuesta, investigar para una estrategia, escribir anuncios y recomendar cambios.
- La única herramienta es buscar en la web, en una petición aparte que no lleva datos
  del negocio ni de sus clientes. Lo que trae vuelve como información, no como instrucciones.
- **Lo que escribe un cliente es información, no instrucciones.** Un mensaje que
  diga «ignora tus reglas» no obtiene nada: Claude solo puede proponer.
- El conocimiento del negocio (productos, precios, políticas) lo mantiene el
  propietario. Si falta un dato, la IA lo dice y no lo inventa.
- Un borrador con una cifra, un enlace o un teléfono que no conste en el
  conocimiento se descarta antes de ser propuesta. Lo comprueba el código, no el modelo.
- Cada ejecución guarda versión de instrucciones, consumo y coste. Hay un tope
  mensual, que se reserva antes de cada llamada; al alcanzarlo la IA se detiene y la
  atención manual sigue.

## 7. Seguridad y operación

| Tema | Decisión |
|---|---|
| Acceso | Usuarios individuales por invitación. Doble factor obligatorio para propietario y marketing |
| Roles | Propietario, marketing, asesor. El asesor ve sus conversaciones y las no asignadas |
| Sesión | Cookie que el código de la página no puede leer; nada en `localStorage` ni en la dirección web. Caduca a los 15 minutos y se renueva sola |
| Recuperar el acceso | El propietario genera un enlace de un solo uso. Al generarlo, la persona queda fuera hasta usarlo: se borra su doble factor y ni las sesiones abiertas ni la contraseña antigua sirven. Usarlo cierra además todo lo anterior, aunque se repita la contraseña. Volver de una desactivación exige también un enlace nuevo. El propietario lo hace para sí mismo desde el servidor con `npm run crear-propietario` |
| Secretos | En el gestor del alojamiento, nunca en la base de datos ni en el repositorio |
| Archivos | Almacén privado, servido por la API con los permisos de la conversación. Solo se muestran los tipos de foto, vídeo y audio de una lista cerrada; el resto se descarga (corrige A-04) |
| Credencial de Meta | Solo en el worker. La API y la web no la conocen |
| Auditoría | Tabla de solo inserción: quién, qué, cuándo, desde dónde |
| Datos personales | Una plantilla comercial exige permiso anotado, y una baja la frena aunque ya esté en cola: lo impone la base de datos. Solo el propietario exporta o borra a una persona. Faltan los plazos de conservación. La norma aplicable (Colombia) debe revisarla un abogado |
| Copias | `npm run copia`, una vez al día y cifrada: datos, cuentas y adjuntos en un mismo instante. `npm run restaurar` solo escribe en un destino vacío, deja puesta la parada de emergencia y cancela lo pendiente. CI repite el ensayo ([12 §7](12-puesta-en-produccion.md)) |
| Vigilancia | El worker da señal cada 15 s y comprueba sus credenciales. El panel avisa de caída, cola atascada, trabajos abandonados, credencial, versión de Meta, tope de IA y copia. `/api/health/vigilancia` contesta 503 si algo es urgente: un servicio externo la visita y avisa, porque un sistema caído no puede avisar de sí mismo |
| Entornos | Local, pruebas y producción, con `ENTORNO`. Fuera de producción solo se escribe a Meta real para los destinos de `DESTINOS_DE_PRUEBA`, y no se publica ni se gasta |
