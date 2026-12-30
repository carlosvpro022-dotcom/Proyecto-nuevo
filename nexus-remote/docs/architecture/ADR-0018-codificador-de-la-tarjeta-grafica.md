# ADR-0018 · El vídeo lo codifica la tarjeta gráfica, si la hay

**Estado:** aceptada por el propietario · **Fecha:** 2026-12-30

## Contexto

Con el procesador, en el PC del propietario (2560×1440, Ryzen 7 7800X3D), cada
imagen con toda la pantalla en movimiento cuesta entre 17 y 23 ms solo de codificar.
A eso se suma capturarla, y no se llega a 60 por segundo.

## Decisión

En Windows se usa el codificador H.264 de la tarjeta gráfica a través de Media
Foundation, detrás del rasgo `Encoder` que ya existía. El de siempre (openh264)
**se mantiene** y entra solo:

- si el PC no tiene codificador por hardware o ninguno acepta la configuración;
- si falla o deja de contestar durante un segundo a mitad de sesión. La imagen que
  falló se vuelve a codificar completa, así que la sesión no se corta.

El protocolo no cambia, ni tampoco el perfil de H.264: sigue siendo el base
restringido, que es el que admite un iPhone.

## Por qué Media Foundation y no la biblioteca de NVIDIA

Viene con Windows y sirve para NVIDIA, AMD e Intel, porque cada una instala su
codificador con el controlador. La de NVIDIA añadiría una dependencia ajena y solo
valdría para sus tarjetas.

## Un suelo de compresión

Con la pantalla casi quieta sobran bits, y la tarjeta los gastaba todos: llegó a
comprimir con `QP` 0. El flujo era válido (ffmpeg lo lee sin avisos), pero openh264
se negaba a decodificarlo. Con `QP` mínimo 12 lo leen los dos, la calidad medida es
la misma y el gasto bajó de 22 a 12,5 Mbps.

## Medido en el PC del propietario

RTX 4070 Ti SUPER, 2560×1440, su pantalla real desplazándose entera a 60 por segundo:

| | Tarjeta | Procesador |
|---|---|---|
| Por imagen, mediana / p95 | 7,0 / 8,4 ms | 16,8 / 24,7 ms |
| Parecido con el original | 34,1 dB | 32,1 dB |

Capturar suma 2,6 ms por imagen en los dos casos.

## Consecuencias

- `crates/video` deja de prohibir `unsafe` y lo permite solo en su módulo de Windows,
  como ya hacían los demás.
- Los equipos de integración no tienen tarjeta: allí se comprueba el respaldo, no la
  tarjeta. La prueba de la tarjeta está marcada `ignored` y hay que ejecutarla a mano
  en un PC con `--ignored`.
- El programa necesita `mfplat.dll`. Las ediciones N de Windows no la traen: allí no
  arrancará sin instalar antes el paquete de características multimedia de Microsoft.
- Preparar la tarjeta tarda unos 0,3–0,4 s, al empezar y al cambiar de calidad.
