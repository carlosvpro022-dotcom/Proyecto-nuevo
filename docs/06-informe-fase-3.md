# 06 · Informe de la fase 3

Fecha: 30/12/2026. Alcance: atención por WhatsApp, **con Meta simulada**. No se ha
enviado ni recibido ningún mensaje real: falta el número (P7).

## 1. Qué hay

- **Conversaciones**: bandeja, chat, ficha del contacto, responsable y avisos en directo.
- **Contactos** y etiquetas. **Reglas**, que solo preparan borradores.
- **WhatsApp**: estado del número, plantillas, catálogo y actividad de 7 días.
- **Aprobaciones** muestra también los borradores de WhatsApp.

Pulsar «Enviar» cuenta como la aprobación de quien escribe y queda registrada a su
nombre. Lo que prepara una regla exige una aprobación expresa.

## 2. Criterios y su prueba

Con PostgreSQL, Redis, identidad y archivos reales en local, y un servidor que
imita a Meta.

| Criterio | Prueba |
|---|---|
| 3.1 Se conserva lo que hacía el chat | Lista del apartado 3 |
| 3.2 Mensaje sin teléfono (A-02) | Se recibe, se muestra y se responde, también en el navegador |
| 3.3 Fallo de la base al recibir (A-03) | Meta recibe un error, reintenta y el mensaje aparece una vez. También con el worker cortado a mitad |
| 3.4 Estados desordenados (A-09) | Leído, enviado, entregado y fallido desordenados, un estado anterior a la respuesta del envío y dos a la vez |
| 3.5 Adjuntos HTML y SVG (A-04) | Se entregan siempre como descarga, también si llegan como foto. En el navegador, un SVG con código se descarga |
| 3.6 Reglas sin envío (A-01) | Cero mensajes en Meta hasta que una persona aprueba |
| 3.7 Bloqueado y 24 h (A-07) | Al escribir, al salir y en la propia base de datos |
| 3.8 Corte tras enviar | Queda «sin confirmar», no se repite, y el aviso de Meta lo aclara |
| 3.9 Responsable y aviso | Dos personas a la vez, por la API y en dos navegadores |
| 3.10 Gestor anterior | `server/` y `web/` eliminados; el código queda en el historial |

## 3. Lo que hacía el gestor anterior

| Función | Ahora |
|---|---|
| Lista, búsqueda (también en los mensajes), filtros, fijar, archivar, silenciar, no leídos | Igual, más «Mías» |
| Texto, citas, reacciones, días, carga hacia atrás | Igual |
| Estados y motivo del error | Igual, más «sin confirmar» |
| Fotos, vídeo, audio, documentos, stickers | Igual, con almacén privado |
| Ubicación, productos, pedidos y contactos recibidos | Igual |
| Plantillas con variables y vista previa | Igual |
| Tiempo real, sonido y avisos de escritorio | Igual |
| Contactos, notas, bloqueo, etiquetas, catálogo, métricas | Igual. Bloquear ahora sí impide escribir |
| Respuestas automáticas | **Cambia**: preparan un borrador (D3) |
| Borrar un chat | **Cambia**: se archiva; los mensajes no se borran |
| Marcar como leído al llegar | **Cambia**: solo cuando una persona abre la conversación |
| Listas de difusión | **No se conserva aún**: vuelve en la fase 7 con consentimiento y baja (A-08) |

La difusión es la única función que hoy falta. Está excluida a propósito, porque
enviaba a toda la lista sin permiso registrado.

## 4. Qué NO se ha probado

- **Nada contra Meta real**: ni envíos, ni avisos, ni plantillas, ni catálogo. Hay
  que repetir las pruebas principales con un número de prueba antes de atender clientes.
- **Supabase alojado** y cualquier despliegue. Depende de P5.
- El sonido y los avisos de escritorio: están hechos, pero nadie los ha oído ni visto.
- Otros navegadores, un teléfono físico, lectores de pantalla y carga sostenida.

## 5. Límites conocidos

- No se pueden enviar plantillas con foto en la cabecera, variables con nombre o
  botones variables. Aparecen en la lista, marcadas.
- Grabar notas de voz no existe; se puede adjuntar un audio.
- Los mensajes de grupos se ignoran.

## 6. Al desplegar

- La credencial de Meta va **solo** en el worker ([README](../README.md)).
- Los avisos en directo necesitan una conexión directa o de sesión a PostgreSQL, no
  la de transacciones de Supabase.
- El plan gratuito de Supabase limita cada archivo a 50 MB; WhatsApp admite
  documentos de hasta 100 MB.

## 7. Qué necesita la fase 4

Autorización del propietario. Para usar esto de verdad, además: P2 (¿hay datos que
conservar?), P5 (alojamiento y proyecto de Supabase) y P7 (número, negocio
verificado y método de pago en WhatsApp).
