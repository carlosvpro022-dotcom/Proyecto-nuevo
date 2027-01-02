# ADR-0028 · Jugar en el PC con un mando conectado al iPad

Estado: aceptada, el 01/01/2027. Pedida por el propietario. Ampliada el 02/01/2027 a dos mandos.

## Contexto

El mando se conecta por Bluetooth al iPad, no al PC. Steam Link solo sirve para juegos de Steam.
Un juego de Windows espera un mando conectado a ese Windows, así que hay que crear uno.

## Decisión

1. **La página lee el mando con la función del navegador** (`navigator.getGamepads`). No hay que
   instalar nada en el iPad.
2. **Viaja entero cada vez**: botones, gatillos y palancas. Va por el canal de los movimientos
   ([ADR-0021](ADR-0021-movimientos-del-raton-aparte.md)), donde lo perdido no se repite, y el
   siguiente lo corrige.
3. **Conectarlo es una petición aparte**, `set_gamepad_connected`, que sí se contesta. El PC no
   crea ningún mando hasta que se pide, y lo quita al acabar la sesión.
4. **Un estado que el controlador rechaza se reintenta**, y solo si falla medio segundo seguido se
   da el mando por perdido.
5. **Sin noticias durante un segundo, se suelta todo.** La página repite el estado cada cuarto de
   segundo aunque no cambie. Así un corte no deja el acelerador apretado.
6. **Usa el permiso del teclado.** No da más poder que él. Un permiso nuevo obligaría a tocar los
   dispositivos ya emparejados, y una versión anterior no podría leer su registro.
7. **En Windows lo crea [ViGEmBus](https://github.com/nefarius/ViGEmBus)**, un controlador firmado
   que usan otros programas de este tipo. Los juegos ven un mando de Xbox 360. Se instala aparte,
   lo decide la persona, y sin él todo lo demás funciona igual.

8. **Caben dos mandos, uno por jugador.** Cada mensaje dice de cuál es; sin decirlo, del primero,
   así que una página anterior sigue sirviendo. El primero en que se pulsa algo es el jugador 1. Una
   página nueva con un PC sin actualizar mezclaría los dos en uno.
9. **El primer toque en la pantalla del PC se le deja también a Safari**, cada vez que se entra o se
   vuelve. La página se queda los toques para mover el ratón, y Safari no pasa los botones del mando
   a una página hasta que atiende un toque suyo: el mando aparecía conectado y no hacía nada. Ese
   toque llega al PC como cualquier otro. Comprobado en Safari, en un iPhone simulado: lo atiende
   una vez, también al volver de otra aplicación, y ampliar y el teclado siguen igual. Ahí no hay
   mando, así que falta verlo con uno.

## Alternativas descartadas

- **La inyección de mandos del propio Windows** (`InputInjector`). No pide instalar nada, pero en
  Windows 11 los juegos dejaron de ver los botones después de unas cuantas conexiones, y desde un
  usuario sin privilegios no apareció ningún mando, aunque Windows contestaba que sí.
- **Una biblioteca para hablar con ViGEmBus.** Son cinco órdenes; se escriben con el paquete
  `windows`, que ya se usaba.

## Comprobado

En Windows 11 (ARM, en GitHub), leyendo el mando con XInput, la función que usan los juegos:

- **Mientras el menú Inicio o la búsqueda de Windows están delante, se pierden pulsaciones**:
  Windows usa ahí el mando para sí. Medido en 16 máquinas, entre 2 y 23 cada una. Cerrado el menú,
  22.440 pulsaciones seguidas en otras ocho, sin perder ninguna.
- También funciona desde un usuario sin privilegios: 4 conexiones y 40 pulsaciones, todas vistas.
- **Con una ventana en primer plano, como la de un juego**: los 14 botones, los gatillos y las
  palancas, en 160 conexiones repartidas en cuatro máquinas. Ninguna pulsación perdida.
- Conectarlo suele tardar entre 11 y 110 ms; la primera vez, algo más de un segundo. Un cambio se
  ve entre 1 y 12 ms después.
- Sin noticias se suelta solo, y al acabar el programa desaparece.

`scripts/verificar-mando.mjs`, en Chromium y con la conexión de verdad: cada botón llega al suyo,
60 estados por segundo, y vuelve solo tras un corte. Ahí el mando es inventado.

**Con un mando de Xbox de verdad**, el iPhone del propietario y EA SPORTS FC 27 en su PC
(x64): el juego arranca con su antitrampas y responde al mando. Hubo que tocar antes un botón de la
página; de ahí el punto 9.

**Sin probar**: dos mandos de verdad a la vez, el de PlayStation, y el punto 9 con un mando de verdad.

## Consecuencias

- El proyecto ViGEmBus está archivado desde noviembre de 2023: funciona en Windows 11, pero no
  habrá correcciones. En Windows Server no funciona.
- Un juego con antitrampas puede no aceptarlo. No se intenta evitar.
- Dos mandos, sin vibración, y sin el botón de Xbox, que se lo queda el iPad.
- Si no hay un juego delante, el propio mando maneja Windows y puede abrir el menú Inicio.
- Con el mando puesto, la pantalla del iPad no se apaga sola.
