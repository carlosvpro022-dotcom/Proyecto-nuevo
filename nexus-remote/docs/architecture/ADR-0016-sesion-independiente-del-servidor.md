# ADR-0016 · Una sesión abierta no depende del servidor

**Estado:** aceptada · **Fecha:** 2026-12-27

## Contexto

El servidor de señalización existe para que dos equipos se encuentren. Hasta
ahora también los separaba: si se reiniciaba, o si cualquiera de los dos perdía
su enlace con él, el host cerraba la sesión aunque la conexión cifrada entre
ambos siguiera funcionando perfectamente.

Había además un fallo oculto en sentido contrario. Un router que se reinicia o
un PC que vuelve de dormir dejan la conexión con el servidor abierta solo por un
lado. Nadie la cierra, y el equipo se quedaba ilocalizable creyéndose
disponible.

## Decisión

### El enlace se recupera solo, aparte de la sesión

El enlace vive en su propia pieza (`uplink.rs`), que reconecta con espera
creciente. Perderlo es una noticia más que se atiende entre el ratón y la
pantalla, no un error que tumbe a quien escucha.

La frontera es la **atadura de sesión** ([ADR-0009](ADR-0009-atadura-de-sesion.md)):

| | Se pierde el servidor |
| --- | --- |
| Antes de comprobar quién hay al otro lado | La sesión se cierra: sin servidor no puede terminar de abrirse |
| Después | La sesión sigue; el enlace se recupera por detrás |

Un servidor que calla más de 80 segundos cuenta como perdido. Manda un latido
cada 25, así que tienen que faltar tres.

### El final lo dice la propia conexión

Sin servidor que avise, el final se nota por el canal de control: cuando el otro
extremo cierra, se cierra con él, en milisegundos. Si el otro extremo desaparece
sin cerrar (se queda sin batería, se corta la red), WebRTC tarda unos 30 segundos
en darlo por perdido. A los 4 o 5 segundos avisa de que hay interrupción, y ahí
se sueltan las teclas y los botones que hubieran quedado pulsados.

### `peer_gone` distingue irse de perder el enlace

El aviso gana un campo opcional, `link_lost`. Es un añadido compatible: ausente
significa lo de siempre, y un cliente antiguo que lo reciba lo ignora y cierra,
como hacía. Con un servidor sin actualizar, cada extremo sobrevive a perder **su
propio** enlace, pero no a que lo pierda el otro.

El cliente web, que antes se despedía cortando el enlace, ahora manda `bye`.

### El servidor puede creer libre un equipo que no lo está

En cuanto se corta un enlace, el servidor olvida la sesión. Quien decide es el
host:

- **El mismo dispositivo** que vuelve a pedir sesión sustituye a la suya.
  Hacerle esperar a que caduque sería dejarlo fuera de su propio equipo.
- **Otro dispositivo** recibe un rechazo: el equipo está ocupado.

## Consecuencias

- Revocar un dispositivo y cortar la sesión funcionan también sin servidor.
- El host no puede saber por el servidor que un cliente se quedó sin batería:
  esa sesión ocupa el equipo hasta 30 segundos más que antes, salvo que vuelva
  el mismo dispositivo.
- Un servidor manipulado puede seguir **cortando** sesiones, con un `peer_gone`
  o fingiendo que el mismo dispositivo pide otra. Ya podía antes. Lo que sigue
  sin poder hacer es entrar en una.
- Si la conexión directa se pierde del todo no se renegocia: hay que volver a
  conectar. Cambiar de wifi a datos móviles en mitad de una sesión es ese caso,
  y queda pendiente.

## Descartado

- **Exigir que la sesión nueva se autentique antes de soltar la vieja.** Evitaría
  el corte fingido, a cambio de dos sesiones vivas sobre un mismo ratón durante
  la negociación. Contra un servidor propio no compensa.
