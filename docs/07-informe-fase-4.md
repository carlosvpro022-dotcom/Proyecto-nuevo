# 07 · Informe de la fase 4

Fecha: 30/12/2026. Alcance: Messenger y página de Facebook, **con Meta simulada**. No
se ha publicado nada ni se ha escrito a nadie de verdad.

## 1. Qué hay

- **Messenger** en la misma bandeja que WhatsApp, con el canal a la vista y un filtro.
  Texto, archivos, citas, reacciones, entregado y leído.
- Lo que alguien escribe **desde Facebook**, fuera de Nexus, aparece como «Desde Facebook».
- **Unir fichas** de la misma persona en los dos canales, y separarlas.
- **Marketing y publicidad**: publicaciones con texto, enlace o foto, programación,
  cambios, borrado, comentarios y respuestas. Solo propietario y marketing.

En un chat, pulsar «Enviar» cuenta como la aprobación de quien escribe, igual que en la
fase 3. En la página hay siempre dos pasos: preparar y aprobar. Puede darlos la misma persona.

## 2. Criterios y su prueba

Con PostgreSQL, Redis, identidad y archivos reales en local, y un servidor que imita a Meta.

| Criterio | Prueba |
|---|---|
| 4.1 Bandeja común | Un mensaje por cada canal, por la API y en el navegador |
| 4.2 Ventana por canal | Messenger cerrada con WhatsApp abierta, y al revés. Sin el permiso no hay 7 días; con él, el mensaje sale marcado como respuesta de una persona. El borrador de una regla no los aprovecha, tampoco escribiendo directamente en la base de datos |
| 4.3 Unir y separar | Mensajes, notas, etiquetas y nombre se conservan; al separar, las dos fichas quedan idénticas a como estaban. Se respeta lo cambiado después de unir |
| 4.4 Página con aprobación | Publicar, programar, cambiar, borrar y responder: cero llamadas a Meta antes de aprobar. Lo programado no sale antes de hora ni si quien aprobó perdió el permiso, se retiró o hubo parada. Lo que se modifica o contesta no sale si cambió en Facebook |
| 4.5 Sin Instagram | Una prueba recorre el código y la base de datos y falla si aparece |

## 3. Decisiones

- **La programación la lleva Nexus**, no Facebook: así se revalida al salir y la parada de
  emergencia la frena. Si el sistema está caído a esa hora, sale con hasta 2 h de retraso;
  después caduca.
- La **parada de emergencia retira lo programado**: hay que prepararlo de nuevo.
- Solo se unen fichas de **canales distintos**.
- `WHATSAPP_APP_SECRET` y `WHATSAPP_VERIFY_TOKEN` pasan a llamarse `META_APP_SECRET` y
  `META_VERIFY_TOKEN`: sirven para los dos canales.

## 4. Qué NO se ha probado

- **Nada contra Meta real**: Messenger, publicaciones, comentarios ni permisos.
- Tres detalles que la documentación de Meta no aclara y hay que confirmar con una página de
  prueba: el máximo de 2.000 caracteres por mensaje, la forma exacta de confirmar la lectura
  y si cualquier aplicación puede borrar publicaciones.
- Supabase alojado, otros navegadores, un teléfono físico y carga sostenida.

## 5. Límites conocidos

- Facebook solo deja cambiar el texto de lo publicado desde esta aplicación.
- Una foto por publicación; sin vídeo, historias ni reels.
- No se pueden ocultar comentarios ni iniciar una conversación de Messenger.
- El nombre de quien escribe por Messenger depende de que Meta lo comparta.
- Si una publicación queda «dudosa», no se repite: una persona comprueba si salió.

## 6. Qué hace falta para usarlo de verdad

- La página de Facebook unida al negocio en Meta y una aplicación con los permisos del
  [README](../README.md).
- **Negocio verificado y revisión de la aplicación** por Meta. Hoy no está ninguna de las dos.
- Decidir el alojamiento (P5): los avisos de Meta necesitan una dirección pública.
