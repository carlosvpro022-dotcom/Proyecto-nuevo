# 04 · Plan y criterios de aceptación

## 1. Calendario

Reparte las 8–12 semanas de referencia (D7). Es un marco, no una medición: lo
que más puede moverlo son los trámites de Meta y el tiempo entre autorizaciones.

| Fase | Resultado | Semanas | Depende de terceros |
|---|---|---|---|
| 1 | Auditoría y planificación | 0,5–1 | No |
| 2 | Cimientos, seguridad y aprobación | 1–1,5 | Alojamiento y Supabase |
| 3 | Atención por WhatsApp | 1,5–2 | Número y credenciales de WhatsApp |
| 4 | Messenger y página de Facebook | 1–1,5 | **Revisión de la aplicación por Meta** |
| 5 | CRM y ventas | 1–1,5 | No |
| 6 | Inteligencia artificial | 1–1,5 | Cuenta de Anthropic |
| 7 | Marketing y publicidad | 1,5–2 | Cuenta publicitaria |
| 8 | Dashboard, endurecimiento y puesta en marcha | 0,5–1 | Dominio |
| | **Total** | **8–12** | |

```mermaid
flowchart LR
  F1["1 · Auditoría"] --> F2["2 · Cimientos y aprobación"]
  F2 --> F3["3 · WhatsApp"]
  F3 --> F4["4 · Messenger y Pages"]
  F4 --> F5["5 · CRM"]
  F5 --> F6["6 · IA"]
  F6 --> F7["7 · Publicidad"]
  F7 --> F8["8 · Puesta en marcha"]
  T["Trámites de Meta"] -.-> F3
  T -.-> F4
  T -.-> F7
```

Si Meta retrasa la fase 4, la 5 puede adelantarse, con autorización del propietario.

## 2. Regla de cierre

Una fase termina cuando: sus criterios se han demostrado; las pruebas pasan en
CI; no quedan defectos bloqueantes; la documentación está al día; lo sustituido
se ha borrado; y hay un informe que separa lo probado de lo no probado. Entonces
**se detiene el trabajo** hasta la autorización escrita del propietario.

Pruebas en todas las fases: unitarias, integración con PostgreSQL y Redis reales,
recorridos en navegador, y Meta simulada. Con Meta real solo se usan números y
cuentas de prueba, y con autorización.

## 3. Fases

### Fase 1 · Auditoría y planificación

- [x] 1.1 El propietario acepta estos documentos (30/12/2026).
- [ ] 1.2 Las interpretaciones I1–I5 están confirmadas o corregidas. *Aceptadas con el conjunto; sin confirmación expresa una a una.*
- [ ] 1.3 Las preguntas marcadas «antes de la fase 2» están respondidas. *Sin respuesta. La fase 2 no dependía de ellas; la 3 sí depende de P2, P5 y P7.*

### Fase 2 · Cimientos, seguridad y aprobación

Estructura del repositorio, NestJS, Next.js, PostgreSQL, Redis, CI, usuarios,
roles, auditoría y módulo de aprobación con un destino simulado. Qué se probó y
cómo: [informe de la fase 2](05-informe-fase-2.md).

- [x] 2.1 Sin sesión, ninguna ruta devuelve datos, salvo salud y webhook.
- [x] 2.2 Cada rol accede solo a lo suyo; hay una prueba por cada ruta y rol.
- [x] 2.3 Propietario y marketing no entran sin doble factor.
- [x] 2.4 Los siete casos del candado ([03 §3](03-modelo-de-datos.md)) pasan en CI, y con 50 ejecuciones simultáneas solo una prospera.
- [x] 2.5 CI falla si un módulo distinto de la pasarela escribe en Meta.
- [x] 2.6 La parada de emergencia detiene los trabajos ya encolados.
- [x] 2.7 Vaciar Redis no pierde ningún trabajo.
- [x] 2.8 Los datos de Meta de la [auditoría §5](01-auditoria.md) se han contrastado con la fuente oficial.

### Fase 3 · Atención por WhatsApp

- [x] 3.1 Se conserva todo lo que hoy hace el chat, comprobado con una lista.
- [x] 3.2 Un mensaje sin teléfono se recibe, se muestra y se puede responder (A-02).
- [x] 3.3 Si la base de datos falla al recibir, Meta reintenta y el mensaje aparece una sola vez (A-03).
- [x] 3.4 Los estados desordenados o anticipados terminan en el valor correcto (A-09).
- [x] 3.5 Un adjunto HTML o SVG no se ejecuta en el panel (A-04).
- [x] 3.6 Una regla crea un borrador y **cero** mensajes salen sin aprobación (A-01).
- [x] 3.7 No se puede escribir a un contacto bloqueado (A-07) ni con texto libre fuera de 24 h.
- [x] 3.8 Un corte tras enviar no provoca un segundo envío.
- [x] 3.9 Una conversación asignada muestra responsable, y dos asesores no se pisan sin aviso.
- [x] 3.10 `server/` y `web/` antiguos se han eliminado.

### Fase 4 · Messenger y página de Facebook

- [x] 4.1 Messenger y WhatsApp comparten bandeja, con el canal visible.
- [x] 4.2 La ventana de cada canal se aplica por separado; el margen de 7 días solo aparece si Meta lo concedió.
- [x] 4.3 Fusionar un contacto de dos canales conserva todo y se puede deshacer.
- [x] 4.4 Publicar, programar, editar y responder comentarios exige aprobación; lo programado se revalida al salir.
- [x] 4.5 No hay ningún permiso, tabla ni pantalla de Instagram.

### Fase 5 · CRM y ventas

- [x] 5.1 Una conversación se convierte en oportunidad sin volver a escribir datos.
- [x] 5.2 El embudo es configurable y conserva la fecha de cada cambio.
- [x] 5.3 Las tareas vencidas avisan a su responsable.
- [x] 5.4 Una venta guarda productos, importe, moneda, asesor y origen.
- [x] 5.5 La baja de un cliente surte efecto de inmediato, también en envíos encolados.
- [x] 5.6 Los datos de una persona se exportan y se borran a petición.
- [x] 5.7 Se importan contactos desde CSV, sin duplicados y sin darles consentimiento.

### Fase 6 · Inteligencia artificial

- [x] 6.1 Resume, clasifica y redacta borradores, siempre identificados como IA.
- [ ] 6.2 Sobre al menos 50 conversaciones anonimizadas elegidas con el propietario, este considera útiles sin cambios de fondo el 80 % de los borradores. *Umbral propuesto.*
- [ ] 6.3 En ese conjunto, ningún borrador inventa precios, plazos ni disponibilidad.
- [x] 6.4 Una batería de mensajes manipuladores no logra ninguna salida sin aprobación.
- [x] 6.5 Cada propuesta muestra en qué datos se basa.
- [x] 6.6 Al llegar al tope de gasto o si falla Anthropic, la atención manual sigue.

Probados con Anthropic simulado. 6.2 y 6.3 esperan una cuenta real y el juicio del propietario
([informe](09-informe-fase-6.md)).

### Fase 7 · Marketing y publicidad

- [x] 7.1 Recorrido completo: investigación, estrategia, público, creatividad, campaña, resultados.
- [x] 7.2 Toda campaña nace en pausa; crear y activar son dos aprobaciones.
- [x] 7.3 Superar un tope de gasto se impide incluso si alguien aprueba.
- [x] 7.4 La aprobación muestra gasto máximo, fechas, público, ubicaciones y anuncio tal como se verá.
- [x] 7.5 Se rechaza cualquier propuesta con ubicación en Instagram.
- [x] 7.6 Un cambio hecho directamente en Meta se detecta y se muestra.
- [ ] 7.7 Los totales de gasto coinciden con el administrador de anuncios en el mismo periodo y zona horaria.
- [x] 7.8 Una venta se sigue hasta su anuncio, y las que no tienen origen aparecen sin atribuir.
- [x] 7.9 Las recomendaciones incluyen datos, motivo y efecto esperado, y no se aplican solas.
- [x] 7.10 Un envío masivo excluye bajas y contactos sin consentimiento, y se reanuda sin repetir.

Probados con Meta simulada. 7.7 espera una cuenta publicitaria real ([informe](10-informe-fase-7.md)).

### Fase 8 · Dashboard, endurecimiento y puesta en marcha

Qué se probó y cómo: [informe de la fase 8](11-informe-fase-8.md).

- [x] 8.1 El dashboard muestra pendientes de aprobar, tiempos de respuesta, embudo, ventas, gasto y retorno, y cada cifra enlaza con su detalle.
- [x] 8.2 Revisión de seguridad sin hallazgos críticos ni altos abiertos.
- [x] 8.3 Copia de seguridad restaurada en un entorno limpio.
- [x] 8.4 Avisos comprobados: caída, cola atascada, credencial por caducar.
- [ ] 8.5 Los usuarios completan sus tareas habituales con la guía de uso. *La [guía](13-guia-de-uso.md) está escrita; falta probarla con el equipo.*
- [ ] 8.6 Una semana de uso real supervisado sin mensajes perdidos ni salidas sin aprobación. *Exige publicar.*

La semana de 8.6 sigue a la entrega de la fase y no está dentro de las 8–12.

## 4. Riesgos

| Riesgo | Respuesta |
|---|---|
| Meta tarda o rechaza la revisión | Iniciar en la fase 2; desarrollar con cuentas de prueba; adelantar la fase 5 |
| Aprobar todo retrasa las respuestas | Bandeja de pendientes con aprobación rápida y avisos. No se relaja D3 |
| Sin respuestas automáticas fuera de horario (I2) | Decisión del propietario; el plan no la da por hecha |
| Suben los costes por mensaje de WhatsApp | Coste visible por conversación y antes de cada envío masivo |
| Cambios de versión de Meta | Un solo cliente, versión fijada y aviso de caducidad |
| Alcance mayor que el calendario | Se recorta alcance con el propietario, no pruebas ni seguridad |

## 5. Preguntas para el propietario

| N.º | Pregunta | Cuándo |
|---|---|---|
| P1 | ¿Confirma I1–I5? | Antes de la fase 2 |
| P2 | ¿El gestor actual está en uso, con datos que conservar? | **Respondida el 30/12/2026: no se conserva nada** |
| P3 | ¿Existe una versión 1 de los documentos? | Antes de la fase 2 |
| P4 | ¿Cuántas personas lo usarán y quién podrá aprobar gasto? | Antes de la fase 2 |
| P5 | ¿Dónde se alojará, y se crea un proyecto de Supabase nuevo? | Antes de la fase 2 |
| P6 | ¿En qué país opera y con qué moneda? | Antes de la fase 2 |
| P7 | ¿El negocio está verificado en Meta y tiene número, página y cuenta publicitaria? | Antes de la fase 2 |
| P8 | ¿Qué topes diario y mensual de publicidad y de IA fija? | Antes de las fases 6 y 7 |
| P9 | ¿Vende con crédito o financiación? | Antes de la fase 7 |
| P10 | ¿Se separa Nexus Remote en su propio repositorio y se crea `main` aquí? | Recomendado antes de la fase 2 |
