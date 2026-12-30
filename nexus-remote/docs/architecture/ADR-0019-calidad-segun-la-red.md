# ADR-0019 · La calidad se ajusta sola a la red

**Estado:** aceptada (la función la pidió el propietario) · **Fecha:** 2026-12-30

## Contexto

El PC enviaba siempre la calidad pedida. Si la red se estrechaba, lo que no cabía hacía
cola o se perdía: medido a 1 Mbps, la imagen se congelaba por completo.

## Decisión

1. **Se mide lo que cabe** con los avisos que los navegadores ya mandan (*transport-wide
   congestion control*). Se recorta cuando los paquetes empiezan a esperar o se pierde
   más de un 10 %, y se vuelve a subir poco a poco. Está en `transport/bandwidth.rs`.
2. **Se reparte lo que hay** (`windows-host/adapt.rs`): primero se comprime más; por
   debajo de 5 Mbps, 30 imágenes por segundo; por debajo de 2, además al 60 % del tamaño;
   por debajo de 0,8, 15 por segundo y al 50 %. Nunca mejora la calidad pedida.
3. **Se envía al ritmo que cabe** (`transport/outlet.rs`). Lo que no cabe espera en el PC,
   no en la red; un paquete que ya va de camino no se repite; un fotograma completo tira
   lo anterior; y con cola se captura menos.
4. **La tasa se cambia sin empezar de nuevo**, porque cada fotograma completo cuesta, con
   poca red, casi un segundo de imagen parada.
5. **Lo que no se mueve se ve entero y nítido** (`windows-host/screen.rs`). Al pararse la
   pantalla se repite la misma imagen hasta dos segundos: el codificador gasta en detalle
   lo que ya no gasta en movimiento. Y si iba reducida, al segundo se envía a tamaño
   entero. Vuelve al reducido cuando lo que se mueve no cabe; un cursor que parpadea o
   unas letras no cuentan.

El protocolo no cambia: se usa `allow_adaptive_downscale`, que ya existía. El cliente web
la activa siempre; la elección «Fluida» o «Nítida» sigue siendo el máximo.

## Por qué un medidor y una salida propios

La biblioteca trae los suyos, y se probaron o leyeron antes:

- Su medidor sube 60 kbps por segundo después de un recorte: volver de 1 a 20 Mbps le
  llevaría unos cinco minutos. El nuestro usa el mismo enganche (`BandwidthEstimator`).
- Su salida regulada no distingue los repetidos. Con la línea llena el navegador pide lo
  mismo muchas veces, y contestar a todo la llenaba de copias: la imagen no volvía.

No hay criptografía ni protocolo nuevos: solo cuándo sale cada paquete.

## El codificador del procesador

En modo pantalla es más nítido, pero manda un fotograma completo en cada cambio grande y
la biblioteca no deja quitarlo. Por debajo de 1,8 Mbps se usa su modo cámara: con 900 kbps
salen 159 imágenes de 180 en vez de 15, menos nítidas. La tarjeta gráfica no lo necesita.

En el PC del propietario (RTX 4070 Ti SUPER) la tasa baja de 20 a 4 Mbps y vuelve sin
ningún fotograma completo.

Los completos sin que nadie los pida pasan de cada 4 a cada 10 segundos.

## Medido

`scripts/verificar-red-lenta.sh`: Chromium real, límite puesto por el núcleo de Linux,
codificando con el procesador, texto en movimiento con un vídeo al lado. El retraso es
desde que se pinta en el PC hasta que se ve.

| Red | Sin ajuste | Con ajuste |
|---|---|---|
| 5 Mbps | Bien (contenido más ligero) | 29 por segundo, 46–50 ms |
| 1 Mbps | 0 por segundo, 3,5 s de retraso | 27–28 por segundo, 49–56 ms |
| Al volver a 50 Mbps | — | Tamaño entero a los 8–12 s, todo a los 16 s |

Los números cambian algo de una vez a otra. La prueba exige menos de 400 ms, 10 por
segundo y recuperarse antes de 40 s.

Texto quieto con la red a 1 Mbps, contraste medio de los bordes en Chromium: 4788, y 952
sin el punto 5 (a 5 Mbps, 5650). Tarda unos 2 s.

En la tarjeta del propietario, a 2560×1440 y con texto pasando por páginas o desplazándose,
error medio por punto al pararse y a los 2,5 s:

| Tasa | Páginas | Desplazar |
|---|---|---|
| 18 Mbps | 3,3 → 1,4 | 1,5 → 1,3 |
| 4 Mbps | 10,2 → 5,6 | 10,1 → 3,3 |
| 2,2 Mbps | 18,3 → 11,0 | 16,1 → 7,9 |

También se midió pedir un fotograma completo, que al principio la empeora, y multiplicar
la tasa por cuatro, que afina antes pero llena la línea y retrasa lo siguiente.

## Consecuencias

- Al bajar de golpe todavía hay una pausa de alrededor de un segundo.
- Mientras pasa la imagen entera (uno o dos segundos a 1 Mbps), un cambio pequeño espera
  a que termine. Uno grande no: la sustituye.
- Cambiar de red (de Wi-Fi a datos) es otra cosa: [ADR-0020](ADR-0020-volver-solo-tras-un-corte.md).
