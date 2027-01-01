# 11 · Informe de la fase 8

Fecha: 01/01/2027. Alcance: panel general y preparación de la salida a producción. **No se ha publicado nada**, no se ha
tocado Meta ni el proyecto de Supabase, y no se ha escrito a nadie.

**La fase no está cerrada**: 8.5 necesita a las personas del equipo y 8.6, una semana de uso real.

## 1. Qué hay

- **Dashboard general**, que es ahora la primera pantalla: lo pendiente, tiempos de respuesta, ventas, publicidad, embudo y
  gasto de la IA, en 7, 30 o 90 días. El asesor ve lo suyo, sin publicidad ni IA.
- **Avisos del sistema** en el panel, y los urgentes en todas las pantallas de propietario y marketing.
- **Una dirección para un vigilante externo**, que avisa fuera del sistema cuando este se cae.
- **Copia de seguridad cifrada** y restauración, con un ensayo que se repite solo.
- **Entorno de pruebas** que no puede escribir a clientes, publicar ni gastar.
- **Imágenes listas para publicar**, [pasos de la puesta en producción](12-puesta-en-produccion.md),
  [guía de uso](13-guia-de-uso.md) y [revisión de seguridad](14-revision-de-seguridad.md).

## 2. Criterios y su prueba

| Criterio | Estado | Prueba |
|---|---|---|
| 8.1 Panel | Hecho | Cada cifra se compara con sus datos en el servidor, y en un navegador se abre su detalle. Con permisos por rol y en tamaño de teléfono |
| 8.2 Seguridad | Hecho | Ningún hallazgo crítico ni alto abierto. Se encontró y corrigió uno alto. No es una auditoría independiente |
| 8.3 Copia restaurada | Hecho, en local | En otra base de datos, otra identidad y otro almacén, vacíos: mismas tablas y filas, el propietario entra con su contraseña y su doble factor, y los adjuntos son idénticos. Una copia alterada o con otra clave se rechaza sin escribir nada |
| 8.4 Avisos | Hecho, simulado | Caída: se mata el worker, y luego la API, y se mira la dirección de vigilancia. Cola atascada y credencial por caducar, con datos de prueba y una Meta simulada |
| 8.5 El equipo con la guía | **Pendiente** | La guía trae la lista de tareas por rol |
| 8.6 Semana supervisada | **Pendiente** | Exige publicar |

## 3. Decisiones

- **El tiempo de respuesta** va del primer mensaje sin contestar a la primera respuesta que salió. Cuenta también las noches.
  Se enseña lo habitual (la mitad se contesta antes) y el plazo en que salen 9 de cada 10, no la media: un olvido de dos días la falsea.
- **El retorno** es lo vendido desde anuncios entre lo gastado. Sin gasto no se enseña.
- **Tras restaurar, nada sale solo**: parada de emergencia puesta y todo lo pendiente cancelado.
- **La clave de las copias no está en el sistema.** Si se pierde, no se pueden leer.

## 4. Qué NO se ha probado

- **Nada en un servidor real.** Las imágenes se construyeron y arrancaron aquí, con la base de datos local.
- **Restaurar en Supabase de verdad.** Allí los permisos sobre las cuentas son otros, y el doble factor podría no pasar de un
  proyecto a otro. Hay que ensayarlo antes de usar datos reales.
- **Que Meta avise de la caducidad como dice su documentación**, que no aclara qué significa una fecha a cero. Se toma como «no caduca».
- Ningún servicio externo de vigilancia: hay que elegirlo y comprobarlo parando el worker.
- Volumen: las cifras se probaron con pocos datos.
- Lo pendiente de las fases 6 y 7: Anthropic, Meta y la cuenta publicitaria reales.

## 5. Límites conocidos

- Una copia al día: un fallo grave puede perder hasta 24 horas. Lo enviado y recibido seguiría en Meta, pero no vuelve solo.
- Restaurar trae de vuelta a quien se borró o se desactivó después de la copia. Los pasos dicen cómo repetirlo.
- Los avisos no llegan al móvil por sí solos: los manda el vigilante externo, y no dice cuál es el fallo.
- Una sola copia del worker. Si se para, nada se pierde, pero nada sale hasta que vuelva.

## 6. Cómo se cierra

1. El propietario elige alojamiento, dominio, vigilante y sitio para las copias, y **autoriza publicar**.
2. Entorno de pruebas con números del equipo. Restauración ensayada en Supabase.
3. El equipo hace la lista de la guía: 8.5.
4. Producción y una semana supervisada: 8.6.
