# 05 · Informe de la fase 2

Fecha: 30/12/2026. Alcance: cimientos, seguridad y aprobación, **con destino
simulado**. No hay ningún canal real conectado: nada llega a clientes ni a Meta.

## 1. Qué hay

- **Entrada**: invitación por enlace de un solo uso, contraseña y doble factor.
- **Aprobaciones**: proponer, aprobar, rechazar, retirar y resolver resultados
  dudosos. Tres operaciones simuladas: mensaje, publicación y anuncio con gasto.
- **Configuración y seguridad**: parada de emergencia, datos del negocio,
  personas y registro de actividad.
- Los demás departamentos aparecen en el menú con la fase en que llegan.

## 2. Criterios y su prueba

Con PostgreSQL 17, Redis 8 y el servidor de identidad de Supabase reales.

| Criterio | Prueba |
|---|---|
| 2.1 Sin sesión no hay datos | Cada ruta existente, sin sesión y con una falsa. Una ruta nueva sin declarar hace fallar la prueba. Solo son públicas la salud y las de entrar, renovar y salir; el webhook llega en la fase 3 |
| 2.2 Cada rol, lo suyo | Cada ruta con cada uno de los tres roles, más la visibilidad de propuestas |
| 2.3 Doble factor | Alta, código incorrecto, entrada solo con contraseña y pérdida del teléfono |
| 2.4 Candado | Los siete casos, 50 ejecuciones simultáneas y 20 aprobaciones simultáneas: siempre una sola salida |
| 2.5 Una única puerta de salida | Análisis del código, con un caso que debe fallar y falla |
| 2.6 Parada de emergencia | Con trabajos ya encolados y activada en plena carga |
| 2.7 Redis vaciado | Antes de arrancar el worker y con él en marcha: no se pierde ni se repite nada |
| 2.8 Datos de Meta | [Auditoría §5](01-auditoria.md), con la documentación oficial |

Un recorrido en Chromium cubre instalar, invitar, aprobar, detener y salir.

## 3. Qué NO se ha probado

- **Supabase alojado.** Se usó su servidor de identidad en local, no un proyecto
  en la nube. Falta comprobar claves, firma y plan con el proyecto que se elija.
- **Ningún despliegue**, dominio ni HTTPS. Depende de P5.
- **Nada de Meta**: ni envíos ni credenciales.
- Otros navegadores, lectores de pantalla y carga sostenida.
- Copias de seguridad y su restauración: fase 8.

## 4. Decisiones tomadas al construir

| Decisión | Motivo |
|---|---|
| La parada **cancela** lo aprobado y no enviado | Reanudar no debe soltar de golpe lo que se quiso frenar |
| Restablecer o reactivar a alguien lo deja fuera hasta usar un enlace nuevo | Si no, quien supiera la contraseña antigua podría registrar su propio teléfono |
| El enlace lo entrega el propietario, sin correo automático | Evita contratar un servicio de correo ahora |
| Un resultado dudoso nunca se reintenta solo | Es preferible comprobar a enviar o gastar dos veces |
| Los topes diario y mensual de gasto quedan para la fase 7 | Faltan P8 y las campañas reales. Hoy cada propuesta declara su máximo |

## 5. Al desplegar

- La web debe estar detrás de un proxy que **añada** la dirección real del
  visitante a `X-Forwarded-For`. `TRUSTED_PROXIES` indica cuántos hay. Sin eso,
  el freno por dirección y la IP del registro se pueden falsear; el freno por
  cuenta no.
- La API no debe ser accesible directamente desde internet; solo desde la web.
- El gestor anterior sigue en el repositorio hasta la fase 3, con los defectos de
  la auditoría. No debe publicarse.

## 6. Qué necesita la fase 3

Autorización del propietario y respuesta a P2 (¿hay datos que conservar?), P5
(alojamiento y proyecto de Supabase) y P7 (número de WhatsApp y negocio
verificado). Además, un método de pago en WhatsApp.
