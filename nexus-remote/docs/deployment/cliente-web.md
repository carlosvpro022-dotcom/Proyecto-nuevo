# El cliente web: ver y controlar el PC desde un navegador

**Fecha:** 2026-12-27

Un navegador puede ser el dispositivo que ve y controla el PC, sin App Store y
sin un Mac. La comprobación arranca sola el servidor de señalización, el host y
Chromium, y forma parte de `scripts/verificar.sh`:

```bash
node scripts/verificar-cliente-web.mjs
```

## Lo que funciona, ejecutado

| Pieza | Comprobado |
| --- | --- |
| **Identidad** | El navegador se genera una clave Ed25519 con `crypto.subtle`. La privada no es extraíble: ni la propia página puede leerla. Sobrevive a recargar. |
| **El PC comprueba al navegador** | Un navegador sin emparejar no entra. |
| **El navegador comprueba al PC** | Verifica la firma del PC contra su clave pública, que no viene del servidor. Si no cuadra corta, lo dice, y no sale ni una tecla. |
| **Pantalla** | Decodifica H.264 a unos 29 fotogramas por segundo con el perfil de 30, y la imagen cambia cuando cambia la del PC. |
| **Ratón** | Clic izquierdo y derecho, arrastre, rueda. Soltar fuera de la imagen también suelta. |
| **Dedo** | Tocar es un clic; arrastrar, arrastrar; mantener, el botón derecho; dos dedos desplazan. |
| **Teclado** | El texto viaja como texto (`ñ`, `€`, espacios), los atajos enteros y las teclas especiales por su nombre. |
| **Recuperación** | Si la captura se rompe, el navegador vuelve a pedir la pantalla. Si pierde paquetes, pide un fotograma completo y el host contesta aunque la pantalla esté quieta. |

La entrada se comprueba hasta el punto en que en Windows se llamaría a
`SendInput`: el host de pruebas escribe la orden, ya validada y en coordenadas de
pantalla, en lugar de aplicarla.

## Lo que falta para usarlo

- **Emparejar.** Es lo que bloquea el uso real. El panel genera el código y el
  QR, y la lógica que lo canjea está probada, pero **ningún camino del producto
  la llama**: hoy un dispositivo solo queda autorizado en las pruebas. Ver
  [ADR-0010](../architecture/ADR-0010-emparejamiento-por-red.md).
- **Servir la página.** Tiene que llegar por HTTPS: sin contexto seguro el
  navegador no da ni claves ni WebRTC. Falta que el servidor propio la sirva.
- **Ejecutarlo en un iPhone.** Lo comprobado es Chromium con toques simulados.

## Un límite que conviene conocer

La página la sirve un servidor, y quien controle ese servidor puede cambiarla.
La comprobación del PC protege de un servidor de **señalización** manipulado, no
de una **página** manipulada. Una aplicación instalada no tiene ese problema; es
la razón de fondo para hacer algún día la nativa.

## Corrección

La versión anterior de este documento decía que los canales de datos no llegaban
al navegador, que el host no aceptaba los caminos ICE enviados uno a uno y que en
red local no habría conexión directa por los nombres mDNS. **Las tres cosas eran
falsas.** El guion de comprobación esperaba con `page.waitForFunction` y una
función asíncrona; Playwright no espera su promesa, la condición se daba por
cumplida al instante, y se medía milisegundos después de conectar.

Lo que ocurre de verdad: con un nombre mDNS el host aprende la dirección real del
navegador en cuanto recibe su primer paquete, y la biblioteca ICE espera un
segundo antes de aceptar un camino descubierto así, por si aparece otro mejor. De
ahí que conectar tarde algo más de un segundo.
