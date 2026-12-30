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
| **Emparejar** | El navegador abre el enlace del QR y enseña su huella; el PC enseña la misma. Autorizado, se conecta solo. Si se rechaza no entra, y el enlace deja de servir. |
| **Aceptar en el PC** | Sin acceso desatendido no se ve nada hasta que alguien acepta. Si rechaza, el navegador lo dice. |
| **El PC comprueba al navegador** | Un navegador sin emparejar no entra, ni molesta a quien esté en el PC. |
| **El navegador comprueba al PC** | Verifica la firma del PC contra su clave pública, que no viene del servidor. Si no cuadra corta, lo dice, y no sale ni una tecla. |
| **Pantalla** | Decodifica H.264 a unos 29 fotogramas por segundo con el perfil de 30, y la imagen cambia cuando cambia la del PC. |
| **Ratón** | Clic izquierdo y derecho, arrastre, rueda. Soltar fuera de la imagen también suelta. |
| **Dedo** | Tocar es un clic; arrastrar, arrastrar; mantener, el botón derecho. Separar dos dedos amplía la imagen y moverlos juntos desplaza el PC; con la imagen ampliada mueven la vista y, al llegar al borde, siguen desplazando el PC. Los botones − y + hacen lo mismo alrededor de lo último que se tocó. |
| **Teclado** | El texto viaja como texto (`ñ`, `€`, espacios), los atajos enteros y las teclas especiales por su nombre. |
| **Recuperación** | Si la captura se rompe, el navegador vuelve a pedir la pantalla. Si pierde paquetes, pide un fotograma completo y el host contesta aunque la pantalla esté quieta. |

La entrada se comprueba hasta el punto en que en Windows se llamaría a
`SendInput`: el host de pruebas escribe la orden, ya validada y en coordenadas de
pantalla, en lugar de aplicarla.

## Lo que falta para usarlo

- **Un servidor con dominio.** La página la sirve Caddy junto al canal de
  señalización ([despliegue](despliegue.md), o [en el mismo
  PC](en-el-mismo-pc.md)). Tiene que ser HTTPS: sin él el navegador no da ni
  claves ni WebRTC.

## En un iPhone de verdad

La tabla de arriba es de Chromium con toques simulados. El 30 de diciembre de 2026 se
probó con el iPhone y el PC del propietario, por WiFi y Tailscale: se ve la pantalla, y
funcionan tocar, el teclado, ampliar con dos dedos y los botones − y +. Ninguna orden
rechazada.

Ese mismo día, con el vídeo codificado por la tarjeta gráfica y la imagen entera, el
propietario la vio más nítida y mucho más fluida, y ampliar respondió sin problemas. No
se anotó a cuántas imágenes por segundo llegaba. También entra desde su iPad.

Con datos móviles y sin WiFi también conecta. Al mirarlo, Tailscale no había encontrado
camino directo y retransmitía la conexión, cifrada, por uno de sus servidores. No se
midió el retardo.

Chromium no avisó de tres cosas que solo se vieron allí:

- Safari no acepta cualquier perfil de H.264: hay que ofrecerle `42e01f`.
- Ampliar con dos dedos parecía no funcionar, a veces sí y a veces no. Una captura del
  iPhone lo aclaró: la página estaba a 1,9 y Safari seguía pintando el escritorio entero.
  Parece que con un vídeo en directo no siempre redibuja un `transform`: ahora cambia lo que
  mide el vídeo.
- La página nueva podía no llegar: al volver a una versión anterior, sus archivos eran
  más viejos que los guardados y el servidor contestaba que nada había cambiado.
- Si se cambia de aplicación, iOS para la página y la sesión se corta en medio
  minuto. Hay que volver a pulsar **Conectar**.

## Un límite que conviene conocer

La página la sirve un servidor, y quien controle ese servidor puede cambiarla.
Comparar la huella y comprobar la firma del PC protegen de un servidor de
**señalización** manipulado, no de una **página** manipulada. Una aplicación instalada no tiene ese problema; es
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
