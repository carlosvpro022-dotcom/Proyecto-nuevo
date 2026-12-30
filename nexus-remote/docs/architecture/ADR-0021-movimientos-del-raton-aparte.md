# ADR-0021 · Los movimientos del ratón van por su propio canal

**Estado:** aceptada (el propietario autorizó el cambio de protocolo) · **Fecha:** 2026-12-30

## Contexto

El ratón y el teclado iban juntos por `input`, un canal que repite lo perdido y guarda el
orden. Un movimiento perdido dejaba esperando a todos los siguientes: perdiendo uno de cada
diez paquetes, el cursor pasaba parado el 12 % del tiempo, hasta 184 ms seguidos.

## Decisión

1. **Un canal nuevo, `pointer`**, sin orden y sin repeticiones, solo para mover el ratón. Lo
   abre el PC, como los demás. Botones, rueda, teclas y texto siguen por `input`.
2. **Un clic lleva su posición.** Antes de cualquier otra orden, y también si el ratón para
   100 ms, la página repite la última posición por `input`. Allí nada se pierde ni se
   adelanta, así que el clic cae donde se vio.
3. **Lo que llega tarde se descarta.** El PC compara el número de orden, que ya existía, y no
   aplica un movimiento más viejo que lo último atendido. Los de `input` se aplican siempre.
4. **Por `pointer` no se admite nada más.** Un clic, una tecla o cualquier otra petición se
   rechaza, y mover el ratón pasa por el mismo permiso que antes.
5. **No se hace cola.** Si el movimiento anterior no ha salido, el nuevo no se manda.

## Compatibilidad

No cambian los mensajes ni el emparejamiento. Una página anterior no hace caso del canal
nuevo, y con un PC anterior, que no lo abre, la página manda todo por `input`. Las dos
mezclas se han probado.

## Seguridad

El canal va dentro de la misma conexión DTLS, y tampoco se atiende hasta que la sesión está
autenticada ([ADR-0009](ADR-0009-atadura-de-sesion.md)).

## Medido

`scripts/verificar-raton.sh`: Chromium real, con el núcleo de Linux tirando uno de cada diez
paquetes en los dos sentidos.

| | Antes | Ahora |
|---|---|---|
| Tiempo con el cursor parado más de 100 ms | 12 % | 0 % |
| Pausa más larga | 184 ms | 50–67 ms |
| Clics en su sitio | — | 470 de 470 |

## Consecuencias

- Un clic perdido se sigue repitiendo, y con tantas pérdidas alguno tarda de uno a tres
  segundos. Es como antes: es preferible a perderlo.
- A 1 Mbps y perdiendo uno de cada veinte, el cursor pasa del 10 % del tiempo parado al 1 %.
- La prueba no añade retraso, que en una red móvil haría más largos los atascos de antes. En
  un iPhone todavía no está probado.
