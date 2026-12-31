# 08 · Informe de la fase 5

Fecha: 31/12/2026. Alcance: CRM y ventas, **con Meta simulada**. No se ha escrito a nadie
de verdad ni se han importado contactos reales.

## 1. Qué hay

- **Embudo**: «Crear oportunidad» desde la conversación, con un clic. Etapas a tu medida,
  valor, origen, responsable, notas e historial.
- **Tareas** con responsable y fecha. Las vencidas avisan arriba, en cualquier pantalla,
  hasta que se hacen o se aplazan.
- **Productos y ventas**. Una venta cierra su oportunidad. Un error se anula, con motivo;
  no se borra ni se corrige.
- **Permiso para promociones**, por canal, en la ficha del contacto.
- **Importar** contactos desde un CSV: primero se comprueba y después se aplica.
- **Copia y borrado** de los datos de una persona. Solo el propietario.

| | Propietario | Marketing | Asesor |
|---|---|---|---|
| Oportunidades | Todas | Todas | Las suyas y las que no tienen responsable |
| Tareas | Todas | Todas | Las que tiene y las que encargó |
| Ventas | Todas; anula | Todas; anula | Las suyas |
| Productos, etapas, importar | Sí | Sí | No |
| Copia y borrado de datos | Sí | No | No |

## 2. Criterios y su prueba

Con PostgreSQL, Redis, identidad y archivos reales en local, y un servidor que imita a Meta.
El recorrido principal se hizo además en un navegador.

| Criterio | Prueba |
|---|---|
| 5.1 De conversación a oportunidad | Un clic: contacto, canal, título y responsable salen de la conversación |
| 5.2 Embudo configurable | Añadir, ordenar y retirar etapas. Una retirada sigue en el historial. La fecha la pone la base de datos y la aplicación no puede cambiarla |
| 5.3 Tareas vencidas | Avisan a su responsable y a nadie más. Si esa persona ya no está activa, al propietario |
| 5.4 Venta completa | Productos, importe, moneda, asesor y origen. Veinte peticiones iguales a la vez son una venta. La base de datos rechaza un importe que no sea la suma |
| 5.5 Baja inmediata | Un envío ya aprobado y en cola se retira y no sale. Baja y envío a la vez, ocho veces: nunca salió después de la baja. La base de datos lo impide aunque falle la aplicación |
| 5.6 Copia y borrado | La copia se abrió con otra herramienta y contiene mensajes, notas, ventas y la foto. Tras borrar, se buscó a la persona en **todas** las tablas y en el almacén de archivos: no queda nada |
| 5.7 Importación | Sin duplicados, tampoco con dos importaciones a la vez; 10.000 filas; formato de Excel. Una oferta a un importado se rechaza |

## 3. Decisiones

- **Sin permiso anotado no salen plantillas comerciales.** Hay que escribir cómo lo dio: es la
  prueba. Contestar a quien pregunta y los avisos de servicio no lo exigen.
- Una baja llega de tres formas: la anota el equipo, la pide el cliente desde WhatsApp, o escribe
  solo «BAJA», «STOP» o algo equivalente. Dentro de una frase no se interpreta: «¿la cuota baja?»
  no es una baja.
- **El peso colombiano se guarda sin decimales**, igual que en la publicidad de Meta.
- Al borrar a una persona **las ventas quedan en las cuentas sin su nombre**, y el registro
  conserva quién aprobó cada envío, sin el contenido.
- No se puede borrar a alguien con un envío a medias o dudoso: antes hay que resolverlo.
- El origen de una venta lo elige una persona. Seguirlo hasta su anuncio es de la fase 7.

## 4. Qué NO se ha probado

- **Nada contra Meta real**, incluida la baja que el cliente pide desde WhatsApp.
- **La parte legal.** Nexus aporta permisos, bajas, copia y borrado, pero no garantiza por sí solo
  que se cumpla la ley colombiana de datos personales ni la de horarios de contacto. Debe
  revisarlo un abogado antes de enviar promociones.
- Un archivo de contactos real, Supabase alojado, otros navegadores, un teléfono físico y carga
  sostenida.

## 5. Límites conocidos

- **Las copias de seguridad** conservan lo borrado hasta que se renuevan. Su plazo se fija en la fase 8.
- Los **comentarios de la página** no están unidos a contactos: no entran en la copia ni en el borrado.
- Si alguien borrado vuelve a escribir, es un contacto nuevo, sin permiso.
- El aviso de tareas se ve con Nexus abierto. No hay correos ni avisos en el móvil.
- Una sola moneda. No hay impuestos, facturas, cobros ni inventario.
- Las listas muestran hasta 500 oportunidades y 300 ventas o tareas.
- El catálogo propio y el de WhatsApp son distintos.
