# ADR-0024 · Ver y descargar archivos del PC en el teléfono

**Estado:** aceptada · **Fecha:** 2026-12-31

## Contexto

El PC ya sabía listar y enviar archivos, con verificación, pero el teléfono no tenía forma de
pedirlo. Faltaba además que supiera qué carpetas hay: las rutas había que conocerlas. Y las
carpetas compartidas se leían una vez al empezar a atender, así que **dejar de compartir una no
tenía efecto hasta reiniciar**.

## Decisión

1. **`list_dir` con la ruta vacía da las carpetas compartidas**, con el nombre que les puso su
   dueño y, en un campo nuevo y opcional, su ruta. Antes se rechazaba. Es lo único que cambia en
   el protocolo: un extremo anterior sigue entendiéndose con uno nuevo.
2. **Cambiar las carpetas vale al momento**, también en la sesión abierta. Lo que estuviera
   saliendo de una que ya no se comparte se corta.
3. **Sigue sin compartirse nada por omisión.** Las carpetas se eligen en el PC, y la página pide
   `file_read`, que el PC cruza con lo concedido a cada dispositivo. No pide escribir.
4. **El archivo se comprueba antes de ofrecerlo**: tamaño, orden, número de trozos y `SHA-256`,
   con la función del navegador.
5. **Tope de 200 MB.** El navegador calcula el `SHA-256` con el archivo entero en memoria.
   Hacerlo por partes exige otra biblioteca.
6. **Guardar necesita una segunda pulsación.** Safari solo deja abrir el menú de compartir, que
   es donde está «Guardar en Archivos», justo después de tocar.
7. Los nombres de archivo se ponen siempre como texto, y los ocultos no salen.

8. **La descarga cede el paso.** La primera versión enviaba a toda velocidad, y con 5, 20 y
   50 Mbps **la imagen se quedaba parada** hasta el final. Ahora sale por tandas: cada una espera
   a que llegue la anterior, y si tardó de más es que había cola, y la siguiente es menor. Va a
   20 MB/s como mucho, porque en la misma casa sin tope alguna tecla tardaba medio segundo.

| Red | Imagen al descargar, antes | Ahora | Descarga |
| --- | --- | --- | --- |
| 5 Mbps | 0 a 6 fps | 28 fps | 0,3 MB/s |
| 20 Mbps | 0 a 2 fps | 51 fps | 1,2 MB/s |
| 50 Mbps | 1 a 3 fps | 51 fps | 3 MB/s |

## Comprobado

`scripts/verificar-archivos.mjs`, en Chromium y con la política de seguridad de la página real:
descargas idénticas, una vacía y otra de 60 MB; la tecla y la imagen siguen mientras baja;
una carpeta de 250 archivos; cancelar; un enlace que lleva fuera no aparece; dejar de compartir
y quitar el permiso cortan al momento.

## Consecuencias

- Una carpeta con miles de archivos se recorre entera por cada página, en el mismo bucle que
  atiende el ratón. No se ha medido en el PC del propietario.
- A cambio de no estorbar, usa más o menos la mitad de la red.
- No se reanuda una descarga cortada.
- El propietario descargó un archivo en su dispositivo el 31/12/2026.
