# NEXUS REMOTE

Alternativa privada a AnyDesk: controlar un PC con Windows desde un iPhone o un
iPad, desde cualquier parte del mundo, con infraestructura propia y acceso
exclusivo a los dispositivos previamente autorizados.

---

## Estado real del proyecto

La [arquitectura objetivo](docs/NEXUS-REMOTE-ARQUITECTURA-OBJETIVO.md) recoge las
decisiones del propietario y el plan por fases. **La fase 1, sesión firme, está
terminada; las siguientes no están autorizadas.** La
[auditoría](docs/auditoria-2026-12.md) describe cómo estaba todo antes.

Aquí se distinguen tres cosas: lo que se ha ejecutado y probado, lo que está escrito
pero **nadie ha visto en su entorno real**, y lo que no existe. «Windows Server» son
máquinas con Windows real, no el PC del propietario.

### Funciona y está probado

| Pieza | Qué hace |
| --- | --- |
| **Contratos del protocolo** | Mensajes de señalización y de control, permisos por operación, capacidades negociables, perfiles de calidad, monitores, máquina de estados de sesión. Cada petición del canal de control lleva un identificador que el host devuelve en su respuesta: emparejar por orden de llegada no sirve, porque hay peticiones sin respuesta y eventos que el host empuja por el mismo canal. |
| **Identidad criptográfica** | Ed25519 por dispositivo, persistente entre arranques. Verificación estricta de firmas. |
| **Autenticación mutua** | Reto de un solo uso firmado por ambas partes, con defensa contra reflexión y contra reenvío. |
| **Emparejamiento** | El iPhone abre el enlace del QR, y una persona compara la huella de su clave en las dos pantallas y lo autoriza en el PC. Ni el servidor ni quien tenga el enlace pueden autorizarse ([ADR-0010](docs/architecture/ADR-0010-emparejamiento-por-red.md)). |
| **Aceptar la sesión en el PC** | Un dispositivo sin acceso desatendido llama y alguien decide en el PC. Si nadie contesta en un minuto, no entra. |
| **Lista de autorizados** | SQLite con permisos por dispositivo, revocación y borrado. **Revocar corta la sesión abierta en menos de un segundo**, y quitar un permiso detiene al momento lo que dependía de él. |
| **Cortar la sesión desde el PC** | Un botón en el Panel, sin dejar de atender a los demás. |
| **La sesión no depende del servidor** | Una vez abierta, sigue aunque el servidor se caiga, y el PC reconecta por detrás ([ADR-0016](docs/architecture/ADR-0016-sesion-independiente-del-servidor.md)). |
| **Los desconocidos no llegan al PC** | El servidor solo deja pasar a quien el PC conoce, y a quien trae el enlace de un emparejamiento abierto. El PC lo vuelve a comprobar todo ([ADR-0015](docs/architecture/ADR-0015-lista-de-conocidos.md)). |
| **Una sola aplicación** | Abrirla dos veces enseña la que ya estaba. |
| **Límite de intentos** | Bloqueo progresivo por dispositivo. Esperar a que expire no reinicia la escalada. |
| **Restricción de acceso al disco** | Solo las carpetas declaradas. Rechaza recorrido de directorios, enlaces que escapan y nombres reservados de Windows. |
| **Clave del host cifrada en disco** | Una clave guardada antes de que existiera el cifrado se migra al arrancar sin cambiar la identidad del equipo, y si el cifrado falla el host sigue funcionando con la que ya tenía. En Windows cifra con DPAPI, comprobado en Windows Server. |
| **Límites del portapapeles** | Un texto que no quepa en el canal se rechaza en lugar de recortarse: medio comando o media contraseña con aspecto de estar completos es peor que un error. Se copia y se pega desde el teléfono solo al pulsar un botón, y el texto no queda escrito en ningún registro ([ADR-0023](docs/architecture/ADR-0023-copiar-y-pegar.md)). Probado con Chromium. **En Safari no va bien**, según el propietario: pendiente. |
| **Transferencia de archivos** | Listar, descargar y subir, por un canal binario propio. Un archivo subido se escribe aparte y solo aparece en su ruta cuando su contenido coincide con su `SHA-256`: si la sesión se corta, no queda nada a medias. Comprobado moviendo un archivo de varios trozos por un canal WebRTC real y verificando que llega idéntico ([ADR-0012](docs/architecture/ADR-0012-transferencia-de-archivos.md)). |
| **Descargar archivos en el teléfono** | Se ven las carpetas que el PC comparte, por el nombre que les puso su dueño, y nada más. Cada archivo se comprueba con su `SHA-256` antes de ofrecer guardarlo; hasta 200 MB ([ADR-0024](docs/architecture/ADR-0024-archivos-en-el-telefono.md)). Probado con Chromium; falta Safari |
| **Oír el PC en el teléfono** | Solo si se pide, con un botón, y nunca el micrófono. Se mide en un navegador con un tono por cada lado: llega cada uno por el suyo, sin cortes y sin frenar la imagen. El propietario lo oye en su iPad ([ADR-0025](docs/architecture/ADR-0025-sonido-del-pc.md)) |
| **Servidor de señalización** | `/v1/signaling` completo: autenticación Ed25519 del dispositivo, directorio de identidades con testigo de alta, límite de intentos por dispositivo y por origen, enrutado entre los dos extremos, registro de conexiones. |
| **Transmitir la pantalla en una sesión** | La cadena entera en una sesión del producto: el host negocia WebRTC, comprueba quién hay al otro lado, atiende la petición de pantalla, escala, codifica en H.264 de perfil base —el que un iPhone decodifica por hardware—, trocea en RTP y lo cifra; al otro lado se recompone y se decodifica una imagen. Cambiar la calidad en caliente cambia de verdad lo que llega. Sin firmar la atadura de sesión **no sale un solo paquete** ([ADR-0014](docs/architecture/ADR-0014-bombeo-de-pantalla.md)). En Linux los píxeles son sintéticos; en Windows Server, los de la pantalla. |
| **Cliente web** | Un navegador se genera su clave, comprueba al PC y el PC a él, ve la pantalla y la controla con ratón, dedo y teclado. Comprobado en Chromium contra el host y el servidor reales, también lo que no debe pasar: sin emparejar no se entra, y si la identidad del PC no cuadra no sale ni una tecla ([detalle](docs/deployment/cliente-web.md)). En el iPhone y el PC del propietario, con Tailscale, funcionan la pantalla, tocar, el teclado y ampliar por WiFi, y también conecta con datos móviles. |
| **Escalado para el ancho de banda** | Una pantalla 4K no cabe en una conexión móvil. Al reducir se promedian los píxeles en lugar de descartarlos: lo que se transmite es texto, y descartar píxeles borra los trazos finos de las letras. |
| **El teléfono vuelve solo tras un corte** | Al cambiar de red o volver a la página se abre otra sesión entera, con las mismas comprobaciones y sin tocar nada. Si alguien cortó o retiró la autorización, no vuelve ([ADR-0020](docs/architecture/ADR-0020-volver-solo-tras-un-corte.md)). Probado con Chromium real y dos redes, y por el propietario en su iPhone |
| **El ratón no se atasca con mala red** | Los movimientos van por un canal que no espera a lo perdido; los clics y las teclas, por el de siempre, con su posición ([ADR-0021](docs/architecture/ADR-0021-movimientos-del-raton-aparte.md)). Probado con Chromium real perdiendo uno de cada diez paquetes. En el iPhone, todavía no |
| **Varias pantallas** | Un botón para pasar de una a otra. Si se conecta o se quita una durante la sesión, se nota en un segundo y la imagen pasa a la que quede ([ADR-0022](docs/architecture/ADR-0022-varias-pantallas.md)). Cambiar se ha medido con dos pantallas reales y lo ha probado el propietario; desenchufar una, solo con sintéticas |
| **La calidad se ajusta sola a la red** | El host mide lo que cabe y, si no basta, comprime más, luego baja el ritmo y por último el tamaño; al volver la red, sube solo. Con la pantalla quieta, la imagen va entera y se afina ([ADR-0019](docs/architecture/ADR-0019-calidad-segun-la-red.md)). Probado con Chromium real y la red limitada a 5 y 1 Mbps. Con la tarjeta gráfica y un iPhone, todavía no |
| **El vídeo no acapara el PC** | En Windows codifica la tarjeta gráfica, y si no hay o falla, el procesador ([ADR-0018](docs/architecture/ADR-0018-codificador-de-la-tarjeta-grafica.md)). Este usa la mitad de los núcleos, nunca más de cuatro: sin decírselo, openh264 coge todos. Y un fotograma codificado nunca se tira, porque en H.264 perder uno estropea los siguientes: si la red se atrasa, la captura espera. |
| **Conexión cifrada entre dispositivos** | WebRTC de verdad: ICE encuentra camino, DTLS cifra y los canales de datos transportan órdenes. Comprobado de extremo a extremo: un toque enviado por un par llega al otro y se aplica. |
| **El host atiende sesiones** | Se conecta solo, decide cada petición contra su registro local, comprueba quién hay al otro lado y sirve el canal de control. Reintenta con espera creciente si el enlace se cae. **No aplica ni una orden antes de autenticar al otro extremo.** |
| **Historial** | Cada sesión, con su dispositivo, su duración y por qué terminó, y los intentos que no entraron. Borrar un dispositivo no borra lo que hizo. |
| **Captura, ratón y teclado en Windows** | Windows Graphics Capture a 29 imágenes por segundo, con una pantalla de 1024×768. El cursor va al punto pedido, y un clic y un texto con acentos llegan a otra ventana. En Windows Server. |
| **El servidor en el propio PC** | Configurarlo, abrir el cortafuegos, arrancar, levantarse si se cae y parar con su ventana, también si se mata de golpe. En Windows Server 2022 y 2025, con un certificado de prueba. |
| **Autenticación mutua atada al canal** | Cada extremo firma las dos huellas DTLS de la sesión. Si el servidor sustituye una para interceptar, la sesión se aborta ([ADR-0009](docs/architecture/ADR-0009-atadura-de-sesion.md)). |
| **Credenciales TURN temporales** | Derivación HMAC-SHA1 compatible con Coturn, verificada contra un vector de prueba público. |
| **Panel del host** | Aplicación Tauri con 8 pantallas. Muestra datos reales del equipo, y comprueba contra el servidor de verdad. |
| **Atender sin ventanas abiertas** | Como servicios de Windows, cada uno con lo justo: el que habla con la red no tiene privilegios. Se instalan sobre la aplicación sin volver a emparejar, se actualizan y se quitan ([ADR-0026](docs/architecture/ADR-0026-dos-servicios-y-agentes.md)). Probado en Windows Server 2022 y 2025 con Edge como teléfono y un Tailscale de mentira. En el PC del propietario, todavía no |
| **PC del propietario** (Windows 11, 2560×1440) | Probado el 30/12/2026 con Edge en el mismo PC: emparejar, ver la pantalla, ratón, teclado y volver a abrir. Con el procesador la imagen iba a 28 por segundo; con la tarjeta gráfica, codificar su pantalla entera en movimiento mantiene **60** ([ADR-0018](docs/architecture/ADR-0018-codificador-de-la-tarjeta-grafica.md)) |

### Escrito, pero nadie lo ha visto en su entorno real

| Pieza | Qué falta |
| --- | --- |
| **El cliente web en un iPhone o iPad** | El propietario lo usa a diario: ver, controlar, ampliar, cambiar de pantalla y volver tras un corte. También ha descargado archivos. Copiar y pegar no va bien, y falta oír el sonido |
| **Jugar con un mando conectado al iPad** | El PC crea un mando de Xbox con ViGEmBus, y en un Windows 11 de GitHub se lee bien como lo hace un juego ([ADR-0028](docs/architecture/ADR-0028-mando-de-juego.md)). Con un mando de Xbox de verdad en el iPhone del propietario funciona en EA SPORTS FC 27. Caben dos mandos, uno por jugador; falta probarlo con dos de verdad |
| **Conexión desde fuera de casa** | Se ha comprobado entre dos redes simuladas, por camino directo. Falta el router real, DuckDNS, Let's Encrypt y una red móvil |
| **Relay TURN** | Nunca se ha ejecutado. No es obligatorio |

### Todavía no existe

| Pieza | Fase |
| --- | --- |
| Entrar sin que nadie haya iniciado sesión en Windows: pantalla de bloqueo y de inicio, UAC | 4 |
| IPv6 | 5 |
| Cliente nativo de iPhone y iPad, con Face ID. Hace falta un Mac con Xcode | 6 |
| Subir archivos desde el teléfono. El lado del PC ya está | 6 |

### Excluido

**Reiniciar y apagar a distancia**, por decisión del propietario. El código que ya
existía se retiró el 31/12/2026, con sus permisos y su ventana de aprobación
([ADR-0013](docs/architecture/ADR-0013-confirmacion-en-el-host.md)). Un cliente que lo
pida recibe un error.

El panel refleja esta misma distinción con tres estados —*Probado*, *Sin
probar*, *Pendiente*—, y varias pruebas lo sostienen: obligan a decir dónde se
probó lo de Windows, impiden declarar probada la conexión entre redes distintas
sin haberla desplegado, y anunciar capacidades que el host no tiene.

Además del estado del proyecto, el panel comprueba **este equipo concreto**:
intenta enumerar las pantallas, crear el inyector y —si se le pide— conectarse
de verdad al servidor configurado, y enseña lo que ocurrió.

**No hay datos de ejemplo en ninguna parte**
([ADR-0008](docs/architecture/ADR-0008-sin-datos-simulados.md)).

### Verificación

```
1003 pruebas automatizadas en Linux, todas en verde

cargo fmt            sin diferencias
clippy::pedantic     sin un solo aviso, con -D warnings, en Linux y en Windows
panel                las pantallas y los avisos en Chromium con datos reales del backend
cliente web          sesión completa en Chromium: ver, controlar, no entrar sin permiso,
                     y seguir viendo la pantalla con el servidor caído
sesión completa      servidor real, ICE, DTLS, canal de datos y un evento de entrada
                     que llega al final de la cadena
dos redes            servidor en casa y navegador en otra red, con sus routers
Windows Server       las pruebas, y el mismo paquete que se entrega, usado de verdad
```

No hay dobles de prueba
en la sesión completa: el servidor es el de verdad, montado con la misma función que
usa el binario; las claves son Ed25519 reales; la conexión es WebRTC real; y el
manejador que recibe la orden al final es el del producto, no una copia escrita
para la prueba.

---

## Estructura

```
nexus-remote/
├── crates/                 código compartido
│   ├── core/               protocolo, permisos, estados      ← el contrato
│   ├── security/           identidad, emparejamiento, defensas
│   ├── transport/          WebRTC, ICE, enlace de señalización
│   ├── host/               lo que el PC hace, sin ventana
│   ├── agent/              el escritorio, manejado desde un servicio
│   ├── entrada/            la página y el servidor como servicio, sin privilegios
│   ├── installer/          instala los servicios, los actualiza y los quita
│   ├── nucleo/             el host como servicio, sin privilegios
│   ├── supervisor/         el servicio que lanza a ese agente, y nada más
│   ├── service/            ser un servicio de Windows: parar, avisos, registros
│   ├── local-channel/      hablar entre procesos del PC
│   ├── capture/            captura de pantalla y control de ritmo
│   ├── video/              escalado, H.264 y troceado en RTP
│   ├── input/              ratón y teclado
│   ├── clipboard/          portapapeles, con sus límites
│   ├── file-transfer/      restricción de acceso y transferencias
│   ├── keyvault/           cifrado de la clave del host (DPAPI)
│   ├── power/              bloquear la sesión
│   └── audio/              lo que suena en el PC, comprimido con Opus
├── apps/
│   ├── windows-host/       aplicación Tauri (Rust + React)
│   ├── web-client/         el cliente que se usa hoy, en TypeScript
│   └── ios-client/         pendiente, fase 6
├── server/
│   ├── signaling/          servidor propio (axum)
│   ├── relay/              pendiente: solo se usa Coturn
│   └── auth/               pendiente: la autenticación vive en el host
├── infrastructure/
│   ├── windows/            el servidor en el propio PC
│   ├── docker/             Compose, Dockerfile, proxy inverso
│   ├── turn/               configuración de Coturn
│   └── deployment/         pendiente
├── docs/
│   ├── architecture/       decisiones y por qué (27 ADR)
│   ├── security/           qué protege y qué no
│   └── deployment/         guías
├── scripts/                preparar entorno, verificar, empaquetar
└── tests/                  pruebas que cruzan varios crates
```

---

## Empezar

### Requisitos

- **Rust** 1.90 o superior ([rustup.rs](https://rustup.rs))
- **Node** 20 o superior
- En Linux, las dependencias de Tauri. El script las comprueba e instala.

```bash
cd nexus-remote
./scripts/preparar-entorno.sh            # diagnostica
./scripts/preparar-entorno.sh --instalar # instala lo que falte
```

### Compilar y probar

```bash
cargo test --workspace                   # todas las pruebas de Rust
./scripts/verificar.sh                   # lo mismo que la CI
./scripts/verificar.sh --rapido          # sin panel ni cruce
```

### El panel del host

```bash
cd apps/windows-host
npm install
npm run tauri dev
```

Se abre la ventana, genera la identidad del host en el primer arranque y
muestra los datos reales del equipo.

> En Linux funciona para desarrollo, pero la captura de pantalla y el control
> de entrada devolverán `UnsupportedPlatform`: son específicos de Windows.

### El servidor de señalización en local

```bash
./scripts/servidor-local.sh
curl http://127.0.0.1:8443/v1/info
```

### Desplegar el servidor de verdad

Sigue [`docs/deployment/despliegue.md`](docs/deployment/despliegue.md). En
resumen: una máquina con IP pública, un dominio, y

```bash
cd infrastructure/docker
cp .env.example .env     # rellénelo; el secreto con: openssl rand -base64 48
docker compose up -d
```

---

## Cómo está pensado

Tres ideas gobiernan el diseño. Cada una tiene su ADR.

**1 · El contrato vive en un sitio.** `crates/core` lo compilan a la vez el
host y el servidor. Un cambio incompatible rompe la compilación en el mismo
commit, no en producción
([ADR-0001](docs/architecture/ADR-0001-monorepositorio.md)).

**2 · La validación vive en código portable.** Toda la comprobación que protege
al host —coordenadas acotadas, nombres de tecla válidos, permisos, rutas
permitidas— está en crates sin plataforma, probados de forma exhaustiva en
cualquier máquina. El backend de Windows queda reducido a traducir órdenes ya
verificadas a llamadas del sistema
([ADR-0007](docs/architecture/ADR-0007-verificacion-multiplataforma.md)).

**3 · El servidor no ve nada.** Coordina el encuentro y entrega credenciales
TURN temporales, pero el vídeo y las órdenes de control van cifrados extremo a
extremo con DTLS entre los dos dispositivos
([ADR-0003](docs/architecture/ADR-0003-transporte-webrtc.md)).

### Seguridad

No se implementa ninguna primitiva criptográfica propia: `ed25519-dalek`,
`sha2`, `subtle`. Lo que sí es propio —y está documentado y
probado— es cómo se combinan:

- La transcripción que se firma incluye el **papel del firmante**, lo que
  impide que un atacante devuelva al host su propia firma.
- Las claves de orden pequeño se rechazan **al registrar el dispositivo**, no
  solo al verificar.
- Para emparejar se aprueba **una huella completa**, no «lo que haya pendiente»:
  si la petición cambia entre mirar y pulsar, no se autoriza a nadie.
- Un intento rechazado **no consume memoria** de la guardia antirreenvío.
- Rotar identificadores para esquivar el límite de intentos **no da intentos
  gratis**.

Lo que **no** protege todavía está en la pantalla de Seguridad del panel y en
[ADR-0004](docs/architecture/ADR-0004-identidad-criptografica.md).

---

## Lo siguiente

**Terminar de probarlo en su PC y en su iPhone.** Desde el 30 de diciembre de 2026 se
ve y se controla el PC por WiFi, y conecta con datos móviles. Falta un reinicio real
del PC.
[Guía para el PC](docs/deployment/probar-en-windows.md).

**Ponerlo en marcha desde fuera.** Con una IP pública en casa, el servidor cabe en el
propio equipo, gratis: [guía paso a paso](docs/deployment/en-el-mismo-pc.md), que
empieza por comprobar si su conexión lo permite. Si no lo permite, una máquina
alquilada: [guía completa](docs/deployment/despliegue.md).

**Las fases 2 a 7**, cada una con su autorización:
[plan](docs/NEXUS-REMOTE-ARQUITECTURA-OBJETIVO.md#11-plan-por-fases).

### Comprobar un servidor ya desplegado

```bash
cargo run -p nexus-windows-host --example comprobar_servidor -- \
  wss://su-dominio/v1/signaling "$NEXUS_HOST_ENROLLMENT_TOKEN"
```

Se conecta de verdad, se autentica y se declara disponible. Devuelve 0 solo si
además hay relay TURN, así que vale para un script de comprobación.

### Probar el canal de señalización sin servidor

Las dos cosas se pueden ver funcionando aquí mismo, sin desplegar nada:

```bash
cd nexus-remote
cargo test -p nexus-integration-tests --test senalizacion
cargo test -p nexus-integration-tests --test sesion_extremo_a_extremo -- --nocapture
```

La segunda levanta un servidor de señalización real en un puerto libre, conecta
dos dispositivos con claves Ed25519 propias, negocia WebRTC, verifica la atadura
a las huellas DTLS y entrega un evento de entrada al manejador del host.

---

## Licencia

Propietaria. Uso privado.
