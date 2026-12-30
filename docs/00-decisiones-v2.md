# 00 · Decisiones definitivas — versión 2.0

Aprobadas por el propietario el 30/12/2026. No se modifican sin su autorización.

| N.º | Decisión | Dónde se aplica |
|---|---|---|
| D1 | Plataforma privada para **un único negocio**. Sin multiempresa ni facturación SaaS. Arquitectura modular, ampliable | [02 §1](02-arquitectura.md), [03 §1](03-modelo-de-datos.md) |
| D2 | Canales: WhatsApp Business Cloud API, Facebook Messenger, Facebook Pages y Meta Marketing API. **Instagram, fuera** | [02 §4](02-arquitectura.md) |
| D3 | **Human-in-the-loop** obligatorio. Claude analiza, investiga, redacta, recomienda y prepara. Toda comunicación externa, publicación, activación de campañas y modificación publicitaria que implique gasto requiere aprobación humana | [02 §3](02-arquitectura.md), [03 §3](03-modelo-de-datos.md) |
| D4 | Departamentos: Dashboard general · Atención y conversaciones · CRM y ventas · Marketing y publicidad · Inteligencia artificial · Configuración y seguridad | [02 §2](02-arquitectura.md) |
| D5 | Monolito modular: Next.js, TypeScript, NestJS, PostgreSQL/Supabase, Anthropic API, Meta APIs, Redis/BullMQ cuando corresponda, workers independientes. Sin complejidad innecesaria | [02 §1](02-arquitectura.md) |
| D6 | Publicidad: segmentación, investigación de públicos, estrategia comercial, creatividades, campañas, presupuestos, analítica, atribución de ventas y recomendaciones. **Nada se ejecuta sin autorización** | [02 §5](02-arquitectura.md), [04 fase 7](04-plan-y-aceptacion.md) |
| D7 | Referencia de 8–12 semanas, en ocho fases con pruebas y criterios de aceptación | [04](04-plan-y-aceptacion.md) |
| D8 | Actualizar documentos, diagramas, modelos y criterios. Sin segunda arquitectura ni módulos duplicados. Empezar por auditoría y planificación. No avanzar de fase sin autorización expresa | Todos |

## Interpretaciones pendientes de confirmar

Las decisiones dejan abiertos estos puntos. El plan usa la interpretación
indicada, que es siempre la más restrictiva compatible con el trabajo diario.

| N.º | Pregunta | Interpretación usada |
|---|---|---|
| I1 | ¿Un mensaje que escribe y envía un asesor necesita otra aprobación? | No: pulsar «Enviar» **es** la aprobación, y queda registrada a su nombre. Lo que prepare la IA o una regla sí se aprueba expresamente |
| I2 | ¿Qué pasa con las respuestas automáticas que ya existen (bienvenida, ausencia, palabra clave)? | Dejan de enviarse solas y pasan a crear **borradores** pendientes. Consecuencia: fuera de horario nadie recibe respuesta hasta que una persona apruebe |
| I3 | ¿Pausar un anuncio o bajar su presupuesto, que reduce el gasto, requiere aprobación? | Sí, por D6. El sistema alerta y prepara la pausa; no pausa solo |
| I4 | ¿Se excluye Instagram también como **ubicación** de los anuncios? | Sí. Se fijan ubicaciones explícitas sin Instagram, porque las ubicaciones automáticas de Meta pueden incluirlo |
| I5 | ¿Enviar a Meta las ventas cerradas, para medir campañas, es comunicación externa? | Sí: comparte datos de clientes. Apagado de inicio; si se activa, se aprueba por venta o lote |
