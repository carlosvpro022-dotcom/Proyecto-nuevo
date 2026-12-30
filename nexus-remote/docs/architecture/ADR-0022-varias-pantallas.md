# ADR-0022 · Varias pantallas, y que cambien durante la sesión

**Estado:** aceptada · **Fecha:** 2026-12-30

## Contexto

El PC sabía capturar cualquiera de sus pantallas, pero la página no tenía forma de pedirlo.
Además leía cuáles había al abrir la aplicación y no volvía a mirar: al conectar o quitar una,
la imagen podía quedarse parada y el ratón ir a donde la pantalla ya no estaba.

## Decisión

1. **El PC mira cada segundo qué pantallas tiene**, solo durante una sesión, y también al
   empezarla. Preguntar es más simple que escuchar los avisos de Windows, que necesitan una
   ventana propia, y en el PC del propietario cuesta 10 µs.
2. **Una pantalla se reconoce por su nombre.** Los números se corren al quitar una. Se sigue
   con la que se veía y, si ya no está, se pasa a la principal.
3. **Un solo sitio decide**: la sesión. De ahí salen las coordenadas del ratón y la orden al
   hilo que captura, que vuelve a mirar las pantallas y empieza de nuevo aunque el número sea
   el mismo.
4. **La página recuerda cuál se veía** y la vuelve a pedir tras un corte, antes que la imagen.
5. **Un botón, `1/2`,** que pasa a la siguiente. Solo sale si hay más de una. En un teléfono de
   pie, «Desconectar» se queda en «Salir» para que quepan todos.

No cambia el protocolo: `list_monitors`, `select_monitor` y `monitors_changed` ya existían, y
piden el permiso de ver la pantalla, como antes.

## Medido

En el PC del propietario (2560×1440 y 1920×1080, con la tarjeta gráfica): cambiar de pantalla
tarda 0,34–0,42 s hasta la primera imagen, y llega completa.
El cursor cae donde se pide en las dos, con 1 píxel de error como mucho.

`scripts/verificar-pantallas.mjs` comprueba en Chromium el cambio, dónde caen los toques, quitar
la otra pantalla, quitar la que se ve y volver tras un corte. Las pantallas son sintéticas.

## Consecuencias

- Tras quitar la pantalla que se ve pasa hasta un segundo con la última imagen.
- Desenchufar una pantalla de verdad durante una sesión no se ha probado: hace falta alguien
  delante del PC.
