# ADR-0020 · El teléfono vuelve solo tras un corte

**Estado:** aceptada (la función la pidió el propietario) · **Fecha:** 2026-12-30

## Contexto

Al pasar del WiFi a los datos, o al salir de Safari un rato, la sesión se perdía y había
que volver a conectar a mano. Se reprodujo con Chromium real y dos redes separadas: un
minuto después del cambio la imagen seguía sin volver.

## Decisión

1. **Se abre una sesión nueva y entera**, no se retoma la anterior (`conexion.ts`). El
   dispositivo se autentica, el PC decide contra su registro y los dos firman la atadura
   del canal nuevo. No hay ningún testigo de reanudación que robar, y el protocolo no
   cambia: el PC ya sustituía la sesión de un dispositivo que vuelve (ADR-0016).
2. **La página pregunta al PC cada 2 s** y, si no contesta tres veces, da el camino por
   perdido. No basta con el estado que da el navegador: tras cambiar de red, el PC
   contesta a los sondeos que llegan de la dirección nueva y el navegador se cree
   conectado, mientras la imagen va a la vieja. Así pasaban casi 40 s sin notarse.
3. **Se insiste dos minutos**, contando solo el tiempo con la página a la vista.
   Escondida no abre nada. Mientras vuelve, la última imagen queda atenuada y lo que se
   pulse se descarta.
4. **Un «no» es definitivo.** No se insiste si se pulsa Desconectar, si alguien corta en
   el PC, si se retira la autorización, si el PC atiende a otro o si su identidad no
   cuadra.
5. **Cortar sigue cortando.** Si alguien corta en el PC mientras el teléfono no tiene
   red, este no puede enterarse y volvería. El PC lo recuerda y rechaza la primera
   petición de ese dispositivo; pulsando Conectar sí se entra.

## Qué se corrigió de paso

La página no entendía ningún aviso del PC por el canal de control: llegan en binario y los
leía como texto. Por eso no decía el motivo de un cierre ni volvía a pedir la pantalla
cuando la captura se paraba.

## Cómo se prueba

`scripts/verificar-cambio-de-red.sh`, en la CI, con el servidor, el host y Chromium de
verdad:

| Qué pasa | Resultado |
| --- | --- |
| Del WiFi a los datos | Vuelve sola unos 9 s después del cambio |
| 12 s sin ninguna red | Vuelve unos 5 s después de volver la red |
| El navegador, parado 35 s | Vuelve 2 s después de volver a mirarlo |
| Cortar en el PC, con red y sin ella | No vuelve sola |
| Retirar la autorización sin red | El PC la rechaza y deja de insistir |
| Desconectar mientras vuelve | No vuelve |

En Safari, con el iPhone y Tailscale, el propietario comprobó el 30/12/2026 que vuelve sola
al quitar el WiFi y al cambiar de aplicación. Ahí no se han medido los tiempos.

## Consecuencias

- Un dispositivo **sin** acceso desatendido también lo intenta, pero alguien tiene que
  aceptar otra vez en el PC. Una aceptación vale para una sesión.
- Si la red vuelve por sí misma en más de 6 s, se abre otra sesión aunque la anterior
  quizá habría revivido. Cuesta alrededor de un segundo.
- El PC no olvida un corte hecho sin red hasta que ese dispositivo pide entrar o se
  reinicia la aplicación.
