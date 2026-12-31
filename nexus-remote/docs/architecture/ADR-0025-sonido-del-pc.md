# ADR-0025 · Oír en el teléfono lo que suena en el PC

Estado: aceptada, el 31/12/2026. Pedida por el propietario.

## Contexto

El permiso (`receive_audio`) y la orden para encenderlo (`set_audio_enabled`) existían desde el
principio, pero el PC contestaba que no estaba hecho. Faltaba capturar, comprimir y enviar.

## Decisión

1. **Se captura lo que va a los altavoces**, con WASAPI en modo bucle. **El micrófono no se abre
   nunca.** En el PC se sigue oyendo igual.
2. **Apagado hasta que se pide.** Sin pedirlo no se captura nada. Se deja de capturar al apagarlo,
   al quitar el permiso y al acabar la sesión. Si la conexión se corta y vuelve, sigue como estaba.
3. **Opus**, con su biblioteca oficial (`libopus`, a través del paquete `opus`). Es el formato que
   todo navegador entiende en WebRTC. Se compila dentro del programa: no añade archivos.
4. **Va cifrado, por la misma conexión que la pantalla**, en una pista y un flujo aparte. En el
   mismo flujo, el navegador retrasaría la imagen para que cuadraran.
5. **El sonido no espera detrás de la imagen.** Ocupa 128 kbps como mucho, y 64 o 32 si la red
   es estrecha.
6. **El silencio no se envía**, pero se cuenta: el siguiente paquete dice cuánto duró.
7. Si cambian los altavoces, por ejemplo al enchufar unos auriculares, se pasa a los nuevos.
8. Un aviso nuevo, `sound_stopped`, dice que no se pudo capturar. Es lo único que se añade al
   protocolo, y una página anterior lo ignora.

## Comprobado

`scripts/verificar-sonido.mjs`, en Chromium: el PC de pruebas emite un tono distinto por cada
lado, y se mide el sonido ya descomprimido. Cada tono sale por su lado, sin cortes. Después de un
silencio se vuelve a oír entre 120 y 140 ms más tarde. La imagen va a los mismos 58 fps con sonido
y sin él. Apagado o sin permiso, no se captura.

Con una red de 5 Mbps, cuando el PC tantea cuánto cabe y se pasa, la imagen se para unos 300 ms
(ya ocurría antes) y **el sonido se corta entre 0,1 y 0,2 segundos**, cada diez o quince segundos.
El resto del tiempo no pierde nada. Al caer de golpe a 1 Mbps se corta cerca de medio segundo.

En el PC del propietario, el 31/12/2026, con `medir_sonido`: sin nada sonando no llega ninguna
muestra, y un tono de 440 Hz y muy bajo volumen se captura con su frecuencia y su volumen.

En Safari, el 31/12/2026: en un iPhone simulado el sonido llega y se reproduce, también con el
teclado abierto, y **el propietario lo oye en su iPad**. En un iPhone de verdad no está confirmado.

El botón estaba dentro del menú y no se encontraba: ahora es un altavoz en la barra. A los tres
segundos de encenderlo, la página dice si llega sonido, si en el PC no suena nada o si el
navegador no lo reproduce.

## Consecuencias

- Compilar pide `cmake` y un compilador de C.
- Una película con protección anticopia puede salir muda: lo decide Windows.
- La imagen y el sonido no se cuadran entre sí.
- Cada vez que se abre la página hay que encenderlo: el navegador exige una pulsación.
