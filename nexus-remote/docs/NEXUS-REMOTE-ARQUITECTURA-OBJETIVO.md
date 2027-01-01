# NEXUS REMOTE · Arquitectura objetivo

**Fecha:** 27 de diciembre de 2026 · **Estado:** aprobada como referencia. Autorizada solo la **fase 1**, ya terminada; las demás esperan autorización ·
**Base:** rama `feat/nexus-remote`, commit `767f355`

Este documento compara lo que hay con los requisitos nuevos, propone la arquitectura
y ordena el trabajo. **No se ha modificado código para escribirlo.** Completa la
[auditoría](auditoria-2026-12.md), cuyos números (P-01 a P-22) se usan aquí.

Cada afirmación lleva implícito uno de estos tres grados, y donde importa se dice:

- **Comprobado:** se ha ejecutado, o se lee en el código.
- **Documentado:** lo dice el fabricante (fuentes en el apartado 14).
- **Por comprobar:** es una hipótesis. Tiene su prueba asignada antes de construir encima.

---

## 1. Resumen y decisiones que se le piden

**Lo que ya sirve.** La sesión cifrada, la identidad por dispositivo, los permisos, el
emparejamiento, el vídeo, el ratón y el teclado funcionan y se conservan. El núcleo
del programa del PC apenas depende de la ventana: Tauri solo aparece en 2 de sus 17
archivos (`commands.rs` y `lib.rs`). Se puede llevar a un servicio sin reescribirlo.

**Lo que no cumple los requisitos nuevos.**

1. Todo depende de que alguien haya iniciado sesión: la aplicación, **y también el
   servidor, Caddy y el aviso a DuckDNS**, que viven en una ventana. Tras un reinicio
   el PC no solo no atiende: ni siquiera se le puede encontrar.
2. No se puede ver ni manejar la pantalla de inicio de sesión, la de bloqueo ni la de UAC.
3. La red es solo IPv4. Si su operador comparte la IP (CGNAT), hoy no hay camino directo.
4. No existe el cliente nativo, y por tanto no hay Face ID.

**La propuesta en una frase:** un servicio sin privilegios que habla con Internet, un
supervisor con privilegios que no habla con Internet, y un agente en cada escritorio
que captura y maneja.

**Decisiones del propietario** (27 de diciembre de 2026). Son requisitos del proyecto.

| | Decisión |
| --- | --- |
| **D1** | Fase 1 autorizada. **Cada fase siguiente necesita su propia autorización expresa** |
| **D2** | Dos servicios separados: **sí** (31/12/2026), con la fase 2 autorizada |
| **D3** | El PIN o la contraseña de Windows **se teclea desde el iPhone** en la pantalla de inicio de sesión. Nunca se guarda, se registra ni pasa por archivos temporales |
| **D4** | Reiniciar y apagar a distancia: **excluidos por completo**. No se implementan en ninguna fase sin una nueva autorización expresa |
| **D5** | Habrá un Mac prestado con Xcode para compilar y probar el cliente nativo. La cuota anual de Apple está sin decidir |
| **D6** | Face ID **obligatorio cada vez** que se abre la aplicación móvil |
| **D7** | Privado: un único propietario y sus dispositivos personales |
| **D8** | Primero P2P directo. Lo demás, solo cuando haga falta |

El programa ya tenía escrito reiniciar y apagar, con aprobación en el PC. Se retiró el
31/12/2026, con su autorización
([ADR-0013](architecture/ADR-0013-confirmacion-en-el-host.md)).

---

## 2. Requisitos definitivos

| | Requisito | Cómo se sabe que está cumplido |
| --- | --- | --- |
| **R1** | Privado: un propietario y sus dispositivos | Un dispositivo no emparejado no logra que el PC reciba nada |
| **R2** | Entrar tras reiniciar, sin nadie delante | Prueba A1 del apartado 12 |
| **R3** | Pantalla de bloqueo, inicio de sesión y UAC, evaluados por separado | A2, A3 y A4 |
| **R4** | Directo primero; TURN solo de respaldo; nada de pago obligatorio | Sesión directa desde datos móviles, con el camino elegido a la vista |
| **R5** | Face ID cada vez que se abre la app | A7 |
| **R6** | Revocación remota inmediata | Sesión cortada en menos de 1 segundo |
| **R7** | Mínimos privilegios y registro de lo administrativo | Los permisos de cada proceso se comprueban en una prueba automática |
| **R8** | No reconstruir, no quitar funciones, cambios pequeños | Las pruebas que hay hoy (948 en Windows) siguen pasando en cada paso |
| **R9** | El PIN o la contraseña de Windows no se conserva en ningún sitio | Tras A1, no aparece en la base, los registros ni los archivos temporales |

Fuera de alcance, por decisión suya: reiniciar y apagar a distancia, varias personas, cuentas de cliente, facturación y
panel web de administración.

---

## 3. Estado actual frente al objetivo

```mermaid
flowchart LR
  subgraph HOY["PC hoy: todo exige una sesión de Windows abierta"]
    V["Ventana negra<br/>iniciar-servidor.ps1"] --> S["nexus-signaling"]
    V --> C["Caddy"]
    V --> D["Aviso a DuckDNS"]
    A["nexus-host.exe<br/>ventana, red, captura,<br/>ratón y base de datos"]
  end
  T["iPhone: Safari"] -->|HTTPS| C
  C --> S
  A --> S
  T <-->|"WebRTC directo, IPv4"| A
```

| Pieza | Hoy | Falta para el objetivo |
| --- | --- | --- |
| Protocolo y permisos (`core`) | Hecho y probado | Campos nuevos, sin romper los actuales |
| Identidad y atadura de sesión (`security`) | Ed25519, desafío y firma mutua | Admitir también P-256, la única clave que acepta el Secure Enclave |
| Transporte (`transport`) | WebRTC directo, probado en CI con dos redes simuladas. **TURN está escrito, pero nunca probado** | IPv6; probar TURN; mostrar el camino usado |
| Señalización (`server/signaling`) | Hecha y probada. Solo deja pasar a los conocidos (P-14) | Arrancar como servicio |
| Captura (`capture`) | Windows Graphics Capture, 29 fps en Windows real | Otro capturador para el escritorio seguro |
| Vídeo (`video`) | H.264 por software | Más rápido (P-08, hecho) y adaptable a la red (P-09, hecho) |
| Entrada (`input`) | `SendInput` en el escritorio normal | Seguir el cambio de escritorio |
| Archivos, portapapeles | Hechos en el PC | Ejecutarse con la cuenta del usuario, no con la del servicio |
| Energía (`power`) | Bloquear. Reiniciar y apagar, **retirados** (D4) | Bloquear es una llamada de escritorio: lo hará el agente |
| Claves en disco (`keyvault`) | DPAPI de su usuario | Pasarlas a la cuenta del servicio sin perder los emparejamientos |
| Panel (`apps/windows-host`) | Tauri y React | Dejar de ser "el programa" y pasar a ser una ventana sobre el servicio |
| Cliente web | Funciona en Chromium y en el iPhone del propietario, por WiFi y con datos móviles | Se conserva |
| Cliente nativo | Solo un README | Todo |
| Audio | Contratos, sin captura | Queda para después |

---

## 4. Qué se reutiliza y qué cambia

**El código ya tiene las costuras necesarias.** La sesión no llama a Windows
directamente: usa interfaces. Basta con escribir una segunda implementación que hable
con el agente en lugar de hacerlo en el mismo proceso.

| Interfaz existente | Hoy la cumple | En el objetivo la cumplirá además |
| --- | --- | --- |
| `CapturerSource` | Captura en el mismo proceso | El agente, por canal local |
| `InjectorSource`, `InputInjector` | `SendInput` en el mismo proceso | El agente del escritorio activo |
| `Clipboard` | Portapapeles del usuario | El agente de usuario |
| `PowerControl` | `LockWorkStation` | El agente de usuario |
| `Vault` | DPAPI del usuario | DPAPI de la cuenta del servicio |
| `DeviceLookup`, `PairingDesk`, `SessionDoor` | Base de datos y ventana | Los mismos, con el panel al otro lado de un canal |

**Se queda igual:** `core`, `security`, `transport`, `video`, `file-transfer`, el
servidor, la base SQLite (con una migración), el cliente web y todas las pruebas.

**Se mueve sin reescribir:** `runtime`, `session`, `store`, `host`, `admission`, `door`,
`confirmation`, `supervisor` y `screen` salen a un crate propio para que los usen tanto
la ventana de hoy como el servicio.

**Es la única pieza sin costura:** `FileService` abre los archivos directamente. En un
servicio, eso sería leer con los permisos equivocados. Hay que ponerle una interfaz y
ejecutarlo en el agente de usuario.

**Es nuevo:** canal local, supervisor, agente seguro, instalador y cliente iOS.

Durante toda la transición **la aplicación actual sigue funcionando** en su modo de
siempre. El servicio es otra forma de arrancar el mismo núcleo, y se puede volver atrás.

---

## 5. Lo que Windows permite y lo que no

Cuatro conceptos que se confunden y aquí se tratan por separado:

| | Qué es | Quién puede estar ahí | Para NEXUS REMOTE |
| --- | --- | --- | --- |
| **Servicio** | Programa que arranca con Windows, sin nadie. Vive en la "sesión 0", que no tiene pantalla | Cuentas de servicio | Red, identidad y permisos. **No puede capturar ni mover el ratón** |
| **Sesión interactiva** | El escritorio de quien ha entrado, `Default` | Los programas de esa persona | Agente de usuario |
| **Inicio de sesión y bloqueo** | Escritorio aparte, `Winlogon`. Antes de entrar no existe ningún usuario | Solo el sistema (`LocalSystem`) | Agente seguro |
| **Escritorio seguro de UAC** | También aparte, mientras Windows pide permiso de administrador | Solo el sistema | Agente seguro, con su propio permiso |

Consecuencias, documentadas por Microsoft:

- Un servicio lanza el agente en la sesión de la persona con `WTSQueryUserToken` y
  `CreateProcessAsUser`. Antes de iniciar sesión no hay usuario, así que ahí solo puede
  haber un proceso del sistema.
- La captura de esos escritorios se hace con **Desktop Duplication**, y solo como
  `LocalSystem`. La que usamos hoy (Windows Graphics Capture) no tiene documentado que
  sirva ahí. Se conserva para el escritorio normal.
- `SendInput` no llega a ventanas con más privilegios que quien lo llama, y **no avisa
  del fallo**. Hoy, si usted abre algo como administrador, el ratón remoto deja de
  responder sobre esa ventana sin ningún mensaje.
- Ctrl+Alt+Supr no se puede imitar con el teclado. Existe `SendSAS`, y solo funciona si
  una directiva de Windows autoriza a los servicios.

**Lo que ningún programa puede resolver:**

| Límite | Consecuencia |
| --- | --- |
| **BitLocker con PIN de arranque** | El PC espera el PIN antes de cargar Windows. No hay acceso remoto posible hasta teclearlo allí. Con BitLocker normal (solo TPM) no pasa. No le propondré desactivarlo |
| PC apagado o suspendido | Nadie contesta. Hay que quitar la suspensión y activar en la BIOS "encender al volver la luz". Encenderlo a distancia exige otro aparato en casa |
| Wi-Fi que solo se conecta al entrar | Antes de iniciar sesión no hay red. Lo mejor es cable |
| Sin monitor conectado | Puede no haber imagen que capturar. Por comprobar en su PC; se resuelve con un adaptador HDMI barato |
| Contenido protegido (algunos vídeos) | Se ve en negro, a propósito |

---

## 6. Arquitectura objetivo

```mermaid
flowchart TB
  subgraph FUERA["Fuera de casa"]
    IOS["App iOS / iPadOS<br/>Face ID + Secure Enclave"]
    WEB["Cliente web<br/>se conserva"]
  end
  subgraph PC["Su PC con Windows"]
    subgraph S0["Sesión 0: arranca con Windows"]
      ENT["Servicio Entrada<br/>Caddy + nexus-signaling<br/>cuentas propias sin privilegios"]
      NUC["Servicio Núcleo<br/>identidad, permisos, WebRTC,<br/>historial. Cuenta sin privilegios"]
      SUP["Servicio Supervisor<br/>LocalSystem. Sin red"]
    end
    subgraph S1["Sesión con pantalla"]
      AU["Agente de usuario<br/>captura, ratón, archivos,<br/>portapapeles, aviso visible"]
      AS["Agente seguro<br/>inicio de sesión, bloqueo, UAC<br/>solo mientras hace falta"]
      PAN["Panel<br/>la ventana de hoy"]
    end
  end
  IOS -->|"señalización, HTTPS"| ENT
  WEB -->|"señalización, HTTPS"| ENT
  ENT <-->|"solo dentro del PC"| NUC
  IOS <==>|"WebRTC cifrado, directo"| NUC
  WEB <==>|"WebRTC cifrado, directo"| NUC
  SUP -->|lanza y vigila| AU
  SUP -->|lanza y retira| AS
  NUC <-->|canal local| SUP
  NUC <-->|canal local| AU
  NUC <-->|canal local| AS
  PAN <-->|canal local| NUC
```

### Componentes y responsabilidades

| Componente | Cuenta | Hace | **No** hace |
| --- | --- | --- | --- |
| **Núcleo** | Virtual, sin privilegios | Red, identidad, emparejar, decidir permisos, sesión WebRTC, historial | Capturar, tocar archivos del usuario, lanzar procesos |
| **Supervisor** | `LocalSystem` | Lanzar agentes, seguir los cambios de sesión, Ctrl+Alt+Supr | Abrir red ni interpretar nada que venga de fuera. Solo acepta una lista cerrada de órdenes |
| **Agente de usuario** | La persona, sin elevar | Capturar, comprimir, ratón, teclado, archivos, portapapeles y **aviso visible de sesión en curso** | Decidir permisos, guardar claves |
| **Agente seguro** | `LocalSystem`, en la sesión con pantalla | Capturar y manejar `Winlogon` y UAC | Archivos, portapapeles. No está en marcha fuera de esos momentos |
| **Entrada** | Virtual, una por programa | Caddy, señalización y aviso de IP a DuckDNS | Conocer permisos ni ver contenido |
| **Panel** | La persona | Mostrar estado, emparejar, revocar, cortar la sesión | Ser necesario para que funcione el acceso remoto |

### Por qué dos servicios y no uno

Lo habitual en este tipo de programas es un solo servicio como `LocalSystem`, y es más
sencillo. Pero dejaría toda la parte que lee datos de Internet (WebRTC, vídeo, mensajes)
con control total de Windows. Separándolos, quien explotase un fallo ahí caería en una
cuenta sin privilegios.

**No es una barrera absoluta, y conviene decirlo:** un Núcleo comprometido podría usar
los agentes para manejar la pantalla. Por eso el escritorio seguro tiene permiso propio,
el agente seguro solo existe cuando hace falta y todo uso queda anotado.

Alternativas descartadas: una tarea programada al iniciar sesión (no cumple R2), el
inicio de sesión automático de Windows (deja el PC abierto y la contraseña recuperable)
y sustituir la pantalla de inicio de sesión de Windows (un fallo puede dejarle sin
entrar ni siquiera delante del PC).

### Canal local

Tuberías con nombre de Windows, con mensajes tipados y tamaño máximo, como los del
protocolo actual.

1. **Quién puede abrirla:** lista de acceso explícita por canal, conexiones desde la red
   rechazadas y primera instancia exclusiva, para que nadie la suplante.
2. **Quién hay al otro lado:** se comprueba el proceso por ambos extremos. El agente
   tiene que ser justo el que lanzó el Supervisor, desde la carpeta instalada; el
   servicio, el que Windows tiene registrado.
3. **Qué puede pedir:** cada canal tiene su lista de órdenes. El panel puede consultar
   sin más, pero **emparejar, dar acceso desatendido o ampliar permisos exige elevación**
   (el aviso de UAC). Hoy cualquier programa abierto con su usuario podría hacerlo.

Límite honesto: un programa malicioso que ya se ejecute con su usuario puede interferir
en el agente de usuario, igual que puede hoy con la aplicación. No gana más de lo que
ya tenía.

### Datos y migración

La base y la clave pasan de `%APPDATA%\NexusRemote` a `%ProgramData%\NexusRemote`,
legible solo por la cuenta del Núcleo. La clave se descifra con su usuario durante la
instalación, se entrega por el canal local y se vuelve a cifrar con la cuenta del
servicio. **La identidad no cambia y los dispositivos emparejados siguen valiendo.** La
carpeta antigua no se borra hasta que usted lo confirme.

---

## 7. Flujos de autenticación

### Emparejar (se conserva)

Igual que hoy ([ADR-0010](architecture/ADR-0010-emparejamiento-por-red.md)): el PC abre
una ventana de tiempo, el teléfono abre el enlace o el QR, y usted compara la huella en
las dos pantallas y aprueba. **Emparejar sigue exigiendo estar delante del PC.** El
acceso desatendido se concede aparte y por dispositivo.

### Abrir la app y conectar

```mermaid
sequenceDiagram
  actor P as Propietario
  participant I as App iOS
  participant E as Secure Enclave
  participant S as Señalización
  participant N as Núcleo (PC)
  P->>I: Abre NEXUS REMOTE
  I->>P: Pide Face ID
  Note over I: Si falla, no se muestra nada y la clave no se puede usar
  I->>S: Hola, soy el dispositivo X
  S-->>I: Desafío
  I->>E: Firma (exige el Face ID anterior)
  I->>S: Firma
  S->>N: X pide sesión
  N->>N: ¿Emparejado, activo, desatendido, permisos?
  N-->>I: Aceptada, por la señalización
  I->>N: Atadura: firma sobre las huellas de cifrado
  N->>I: Atadura del PC
  Note over I,N: Desde aquí, directo y cifrado. El servidor ya no hace falta
```

**Face ID protege la clave, no solo la pantalla.** La clave privada nace dentro del
Secure Enclave con la condición "Face ID actual". Sin Face ID el teléfono no puede
firmar y el PC no abre sesión. Esa es la diferencia con ocultar una página web.

| Situación | Comportamiento |
| --- | --- |
| Abrir la app o volver a ella | Face ID siempre. Al pasar a segundo plano se tapa la imagen |
| Reconexión sin salir de la app | No lo repite: vale el de esa apertura |
| Face ID falla | Interfaz bloqueada. **Sin alternativa con código** |
| Alguien añade otra cara al iPhone | La clave queda inservible. Hay que emparejar otra vez |
| iPad con Touch ID | Mismo mecanismo, con la huella |
| Operación delicada (revocar, cambiar permisos) | Face ID nuevo y firma sobre esa orden concreta |

**Impacto en el protocolo.** El Secure Enclave solo admite claves P-256, y NEXUS usa
Ed25519. Se propone añadir un campo opcional con el tipo de clave; si falta, es Ed25519.
Los dispositivos actuales no cambian ni se emparejan de nuevo. PC y servidor tienen que
actualizarse antes que la app. La alternativa, guardar una clave Ed25519 en el Keychain
con la misma condición, no toca el protocolo, pero la clave pasa por la memoria de la app
al firmar. Es el plan B.

### Entrar tras un reinicio

```mermaid
sequenceDiagram
  actor P as Propietario
  participant I as App iOS
  participant N as Núcleo
  participant V as Supervisor
  participant A as Agente seguro
  participant U as Agente de usuario
  Note over N,V: Windows arranca. Los servicios se inician sin nadie
  N->>N: Conecta con la señalización local y avisa la IP
  P->>I: Face ID y conectar
  I->>N: Sesión autenticada
  N->>V: Hace falta escritorio, y no hay usuario
  V->>A: Lo lanza en la pantalla de inicio de sesión
  A-->>I: Imagen de la pantalla de inicio
  P->>I: Teclea su PIN o contraseña de Windows
  I->>A: Teclas, por la sesión cifrada
  Note over A: Windows inicia la sesión
  V->>U: Lanza el agente de usuario
  V->>A: Lo retira
  U-->>I: La misma sesión sigue, ya con el escritorio
```

Un dispositivo **sin** acceso desatendido no puede entrar aquí: no hay nadie para
aceptarlo, y se rechaza.

### Gestión de credenciales

| Secreto | Dónde vive |
| --- | --- |
| Contraseña o PIN de Windows | **En ningún sitio.** Se teclea, viaja cifrada y no se anota ni en el registro |
| Clave del iPhone | Secure Enclave. No se puede extraer |
| Clave del navegador | Como hoy: no extraíble, en el almacén de Safari |
| Clave del PC | Cifrada con DPAPI de la cuenta del Núcleo |
| Testigo de alta y token de DuckDNS | Cifrados con DPAPI de la cuenta de Entrada |

---

## 8. Conectividad

### Orden de caminos

```mermaid
flowchart TD
  X["El teléfono quiere llegar al PC"] --> A{"¿IPv6 en los dos lados?"}
  A -->|sí| A1["Directo por IPv6<br/>permitiéndolo en el router"]
  A -->|no| B{"¿IP pública propia y<br/>puerto UDP abierto?"}
  B -->|sí| B1["Directo por IPv4<br/>el caso previsto hoy"]
  B -->|no| C{"¿STUN consigue<br/>abrir paso?"}
  C -->|sí| C1["Directo por IPv4"]
  C -->|no| D["TURN, si está configurado<br/>retransmite sin poder leer"]
```

WebRTC prueba los caminos a la vez y elige el mejor; el orden es de preferencia. La app
mostrará **cuál se está usando**, para no llamar "directo" a lo que no lo es.

**Estado real:** se ha comprobado el camino IPv4 con puerto abierto entre dos redes
simuladas en CI. **Nada se ha probado todavía desde datos móviles de verdad.** IPv6 no
puede funcionar hoy: el programa solo escucha en IPv4 (`peer.rs`, `bind_address`) y el
aviso a DuckDNS solo publica esa dirección.

### Detectar el CGNAT

El operador a veces reparte una misma IP entre muchos clientes. Entonces abrir puertos
en su router no sirve, porque hay otro router delante que no es suyo.

1. Leer la IP que el **router** dice tener (a mano o por UPnP, solo consulta).
2. Leer la IP con la que **Internet** le ve.
3. Si no coinciden, o la del router empieza por `100.64` a `100.127`, `10.`, `192.168.` o
   `172.16` a `172.31`: hay CGNAT o un segundo router.
4. Confirmación definitiva: abrir la dirección desde el teléfono **con el Wi-Fi apagado**.

Se añadirá a `comprobar-servidor`, que ya hace parte de esto. El programa no abrirá
puertos por su cuenta.

### Qué hacer en cada caso

| Situación en casa | Señalización | Imagen y control | Coste |
| --- | --- | --- | --- |
| **IP pública** | En su PC (443) | Directo, UDP 51820 | 0 |
| **CGNAT con IPv6** | En su PC, por IPv6 | Directo por IPv6, si el móvil también lo tiene. El router suele bloquear lo que entra: hay que permitir esos puertos hacia el PC | 0 |
| **CGNAT sin IPv6** | **Tiene que salir de casa** | STUN, y a veces TURN | Primero, pedir una IP pública al operador |

En el último caso el problema no es solo el vídeo: el teléfono ni siquiera puede
encontrar al PC. Las salidas, por orden:

1. **IP pública del operador.** A menudo gratuita. Resuelve todo.
2. **Señalización pequeña fuera**, en una máquina gratuita o barata. El programa del PC
   ya sabe conectarse a un servidor remoto: solo cambia la dirección.
3. **Túnel de Cloudflare.** Gratis, pero pide un dominio propio. Atención: el túnel
   descifra el tráfico web, así que Cloudflare podría alterar la página que carga Safari.
   Con la **app nativa** no importa, porque comprueba al PC por su cuenta. Con el cliente
   web sí es una pérdida de seguridad real, y no lo recomiendo ahí.

**STUN.** Desde detrás de un CGNAT hace falta uno externo; el propio en casa no puede ver
la dirección de fuera. Hay gratuitos. Quien lo opere vería su IP y la hora, nunca el
contenido. El [ADR-0006](architecture/ADR-0006-infraestructura-propia.md) descartó
los de terceros, así que haría falta revisarlo con usted.

**TURN.** Nunca obligatorio. **Corrección a la auditoría:** allí escribí que Cloudflare
regala 1.000 GB al mes. Sus propias páginas no coinciden: unas lo dicen para TURN en
general y otra solo si se usa junto a otro producto suyo; si no, 0,05 USD por GB. Hay que
verlo en la cuenta antes de contar con ello.

---

## 9. Gestión de sesiones

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Pedida
  Pedida --> Rechazada: sin permiso o revocado
  Pedida --> Negociando: aceptada
  Negociando --> Cerrada: sin camino o sin autenticar en 30 s
  Negociando --> Activa: atadura comprobada
  Activa --> Recuperando: sin red
  Recuperando --> Activa: vuelve
  Recuperando --> Cerrada: plazo agotado
  Activa --> Cerrada: colgar, revocar o cortar en el PC
  Rechazada --> [*]
  Cerrada --> [*]
```

Ni la caída de la señalización ni un cambio de escritorio sacan a la sesión de "Activa".

| Regla | Hoy | Objetivo |
| --- | --- | --- |
| Cae la señalización con la sesión abierta | **Cumplido** (fase 1) | Sigue, y el PC reconecta por detrás |
| Se revoca el dispositivo | **Cumplido** | Fuera en menos de 1 s |
| Cambian sus permisos | **Cumplido** | Se aplican al momento, sin pasar nunca de lo que pidió |
| Llega otra petición durante una sesión | **Cumplido** | Mismo dispositivo: sustituye a la anterior. Otro: "ocupado" |
| Error interno | **Cumplido** | Siempre se cierra y se anota el motivo |
| Pasa de inicio de sesión a escritorio | No existe | Cambia de agente sin cortar la conexión |
| El agente falla | No existe | El Supervisor lo relanza; la imagen vuelve sola |

**Recuperación de servicios.** Windows los relanza si fallan, con esperas crecientes. Si
uno falla muchas veces seguidas se deja parado y anotado, en vez de girar sin fin.

**Registro.** Quedan anotados: accesos aceptados y rechazados, emparejar, revocar,
cambiar permisos, usar el escritorio seguro y los cambios de
configuración. Nunca lo tecleado, el portapapeles ni el contenido de archivos.

**Nada oculto.** Los servicios aparecen con su nombre en Windows, hay un aviso visible
mientras hay una sesión y se desinstalan desde Configuración.

---

## 10. Riesgos

| | Riesgo | Gravedad | Respuesta |
| --- | --- | --- | --- |
| 1 | El servicio amplía lo que un atacante puede ganar | Alta | Dos servicios, Supervisor sin red, órdenes cerradas, revisión de seguridad antes de instalarlo |
| 2 | Un dispositivo robado acepta un aviso de UAC a distancia | Alta | Permiso aparte y desactivado al principio, Face ID, revocación inmediata |
| 3 | Un fallo del servicio le deja fuera estando lejos | Alta | La aplicación actual sigue como respaldo. **No instalar la primera versión antes de un viaje** |
| 4 | Migrar la clave rompe los emparejamientos | Alta | Copia previa, comprobar antes de cambiar, no borrar la antigua |
| 5 | Desktop Duplication, DPAPI o `SendInput` no se comportan así en `Winlogon` | Media | Prueba mínima en Windows real **antes** de construir (fase 2) |
| 6 | CGNAT sin IPv6 | Media | Averiguarlo ya: es la fase 0 y no necesita código |
| 7 | Windows o el antivirus desconfían de un programa sin firmar que captura y teclea | Media | Instalación en `Archivos de programa`. No pedir que se desactive nada. Firmar cuesta dinero: se decide si hace falta |
| 8 | Versiones distintas de PC, servidor y teléfono | Media | Solo campos opcionales; un mensaje nuevo nunca se envía a quien no lo entiende |
| 9 | Ventanas de administrador no responden al ratón | Media | Detectarlo y avisar. Se evalúa inyectar desde el agente seguro |
| 10 | Revocar un iPhone perdido exige ir al PC | Media | Revocar desde el otro dispositivo, con permiso propio y Face ID |
| 11 | Sin Mac no hay cliente nativo comprobado | Media | GitHub ofrece Mac para compilar, pero **Face ID y Secure Enclave solo se prueban en un iPhone** |
| 12 | Si el repositorio pasa a privado, se agotan los minutos gratuitos de CI, sobre todo los de Mac | Baja | Decidirlo antes de la fase 6; las tarifas han cambiado y hay que mirarlas entonces |

---

## 11. Plan por fases

```mermaid
flowchart LR
  F0["Fase 0<br/>Comprobar red y PC"] --> F5
  F1["Fase 1<br/>Sesión firme"] --> F2["Fase 2<br/>Pruebas mínimas<br/>y separar el núcleo"]
  F2 --> F3["Fase 3<br/>Servicio y<br/>agente de usuario"]
  F3 --> F4["Fase 4<br/>Bloqueo, inicio de<br/>sesión y UAC"]
  F1 --> F5["Fase 5<br/>Conectividad<br/>y reconexión"]
  F1 --> F6["Fase 6<br/>Cliente iOS"]
  F4 --> F7["Fase 7<br/>Fluidez, audio<br/>y monitores"]
  F5 --> F7
```

Cada fase se entrega probada, con el paquete exacto ejecutado en un Windows real, y **la
siguiente espera su autorización**. Las fases 5 y 6 pueden adelantarse a la 3 y la 4 si
usted prefiere.

| Fase | Qué incluye | Qué necesita de usted | Problemas que cierra |
| --- | --- | --- | --- |
| **0. Comprobar** | IP pública o CGNAT, IPv6, BitLocker, cable, monitor, suspensión, versión de Windows | 15 minutos delante del PC y el router | — |
| **1. Sesión firme** — terminada | Detalle abajo | — | P-03, 04, 05, 12, 14, 16, 17, 18, 20, 22 |
| **2. Preparar** | Prueba mínima en Windows de lo dudoso; núcleo a crate propio; canal local. **Sin cambios visibles** | D2 | — |
| **3. Servicio** | Núcleo, Supervisor, agente de usuario, Entrada como servicio, instalador, migración, desinstalador | Su PC para la prueba final | P-06 en parte, P-19 |
| **4. Sin nadie delante** | Agente seguro: bloqueo, después inicio de sesión, después UAC, **por separado** | Reiniciar su PC de verdad | P-06. P-07 deja de aplicar: energía excluida |
| **5. Conectividad** | IPv6, diagnóstico de CGNAT, camino visible, ~~reconexión al cambiar de red~~ (hecha) | Probar con datos móviles | P-10, hecho |
| **6. iOS nativo** | Clave P-256, Face ID, conectar, pantalla, ratón y teclado; después archivos, portapapeles y revocar | D5, iPhone y iPad | P-15 |
| **7. Fluidez y audio** | Vídeo rápido, calidad adaptable, ratón sin esperas, monitores, audio | Medir en su PC | P-08 (adelantado y hecho), 09, 11, 13 |

### Fase 1 en detalle

Es el plan que pidió para la primera fase de correcciones, hecho sobre el código actual.

| | Cambio | Archivos | Riesgo y cómo se contiene | ¿Protocolo? |
| --- | --- | --- | --- | --- |
| **P-05** cierre ante errores | Una sola salida: pase lo que pase se paran los trabajos, se cierra la conexión y se anota. También al pulsar "Detener" (hoy tampoco se cierra). Al arrancar, las sesiones que quedaron abiertas se marcan como interrumpidas | `runtime.rs`, `store.rs` | Cerrar dos veces. Prueba con un fallo provocado en cada paso | No |
| **P-03** revocar y permisos | La sesión escucha los cambios del registro y se vuelve a comprobar. Revocar, borrar o cambiar la clave la corta. Quitar un permiso detiene lo que dependía de él: imagen, tecla pulsada, archivo a medias | `runtime.rs`, `session.rs`, `host.rs` | Una tecla que queda pulsada al quitar el teclado: se suelta siempre | Un aviso nuevo al teléfono. Los clientes actuales lo ignoran |
| **P-18** cortar solo la sesión | Orden nueva por el mismo camino, y botón en el panel | `commands.rs`, `supervisor.rs`, panel | Cortar otra sesión por error: la orden lleva su identificador | No |
| **P-04** independizar la señalización | Con la sesión ya autenticada, perder el servidor no la corta y el PC reconecta por detrás. El final lo decide la conexión directa. El PC pasa a atender una petición nueva durante la sesión: hoy la ignora, y sin este cambio el teléfono se quedaría esperando | `runtime.rs`, `hub.rs`, `sesion.ts` | **El más delicado.** Una sesión muerta que parezca viva: se mantiene la detección propia de WebRTC y el mismo dispositivo puede sustituirla | Mismos mensajes; cambia cuándo se hace caso a "el otro se fue" |
| **P-12** historial | Tabla de intentos rechazados con tope; el historial guarda el nombre y sobrevive al borrado; "visto por última vez" se actualiza | `store.rs`, `supervisor.rs`, panel | Migrar la base: en una transacción y con copia previa | No |
| **P-14** desconocidos | El PC le dice al servidor qué claves admite y si hay un emparejamiento abierto. El resto no llega al PC ni ocupa memoria. Topes mucho más bajos | `signaling.rs`, `ws.rs`, `hub.rs`, `enrollment.rs`, `runtime.rs` | Bloquear a un dispositivo legítimo. El PC **sigue comprobando todo** igual que hoy; esto es una capa más | **Sí**, abajo |
| **P-16** dependencias | `serde_json`, `url`, `cookie` y `curve25519-dalek` a su versión corregida compatible; Vite a la 7 | `Cargo.lock`, `package.json` | Vite cambia de versión mayor, pero solo se usa al compilar. Va en su propio commit | No |
| **P-17** una sola instancia | Bloqueo de un archivo en la carpeta de datos, sin dependencias nuevas | `lib.rs` | Que un cierre brusco lo deje bloqueado: Windows lo suelta solo | No |
| **P-22** cierre del servidor | Primero, averiguar la causa en Windows 2025. Después, que los programas mueran con la ventana | `iniciar-servidor.ps1` | Arreglar algo que solo falle en la prueba | No |
| **P-20** documentación | README, seguridad y estado de funciones según lo comprobado | `README.md`, `docs/`, `commands.rs` | Ninguno | No |

**Orden:** P-16 y P-17, P-05, P-03 con P-18, P-04, P-12, P-14, P-22 y P-20. P-05 va antes
que P-03 y P-04 porque los dos se apoyan en un cierre fiable.

**Impacto del cambio de protocolo de P-14.** El mensaje con el que el PC se anuncia
(`register_host`) gana un campo opcional con las huellas admitidas y el emparejamiento
abierto, y se repite cuando cambia.

- PC nuevo y servidor viejo: el servidor ignora el campo. Funciona como hoy.
- PC viejo y servidor nuevo: no llega la lista y el servidor avisa en su registro. Funciona como hoy.
- Clientes web: no cambian.
- El servidor pasa a saber qué huellas están emparejadas. **No** conoce sus permisos.
  Matiza el [ADR-0011](architecture/ADR-0011-directorio-de-identidades.md), que se
  actualizará.

### Decisiones de arquitectura que se escribirían

| ADR nuevo | Fase | Afecta a |
| --- | --- | --- |
| [0015](architecture/ADR-0015-lista-de-conocidos.md) Lista de conocidos en el servidor (escrito) | 1 | Revisa 0011 |
| [0016](architecture/ADR-0016-sesion-independiente-del-servidor.md) Sesión independiente de la señalización (escrito) | 1 | — |
| [0026](architecture/ADR-0026-dos-servicios-y-agentes.md) Dos servicios y agentes (escrito) | 2 | Completa 0002 |
| [0027](architecture/ADR-0027-canal-local.md) Canal local autenticado (escrito) | 2 | — |
| Captura en el escritorio seguro | 4 | — |
| ~~0020 Confirmación con Face ID~~ | — | Retirado: era para reiniciar y apagar |
| Claves P-256 | 6 | Amplía 0004 |
| IPv6, STUN y CGNAT | 5 | Revisa 0006 |

---

## 12. Pruebas de aceptación

Una función no se da por terminada hasta pasar la suya **en el sitio indicado**.

| | Prueba | Resultado exigido | Dónde |
| --- | --- | --- | --- |
| **A1** | Reiniciar el PC, no tocarlo y conectar con datos móviles | Se ve la pantalla de inicio, se teclea el PIN y aparece el escritorio **sin reconectar** | Su PC |
| **A2** | Bloquear a distancia y desbloquear | La sesión sigue en las dos direcciones | Su PC |
| **A3** | Cerrar sesión de Windows y volver a entrar | Igual | Su PC |
| **A4** | Abrir algo que pida UAC, con y sin el permiso | Con él se ve y responde; sin él se avisa, y no se puede aceptar | Su PC |
| **A5** | Matar cada proceso durante una sesión | Vuelve solo. Matar un agente no corta la conexión | CI en Windows y su PC |
| **A6** | Otro programa intenta usar cada canal local | Rechazado y anotado | CI en Windows |
| **A7** | Abrir la app con otra cara, cancelar y volver de segundo plano | Ni interfaz ni conexión | iPhone |
| **A8** | Añadir otra cara al iPhone | La clave deja de valer | iPhone |
| **A9** | Revocar con sesión abierta, desde el PC y desde el iPad | Cortada en menos de 1 s, y no vuelve a entrar | CI y dispositivos |
| **A10** | Matar la señalización durante la sesión | La imagen sigue, y el PC vuelve a estar localizable | CI, dos redes |
| **A11** | Conectar desde Wi-Fi de casa, otra Wi-Fi y datos móviles | Conecta, y la app dice por qué camino | iPhone |
| **A12** | Pasar de Wi-Fi a datos durante la sesión | Vuelve sola, sin emparejar | iPhone |
| **A13** | Dispositivo sin emparejar | El PC no recibe nada; emparejar uno nuevo sigue funcionando | CI |
| **A14** | Privilegios de cada proceso | Los declarados y ninguno más. El Supervisor no tiene conexiones de red | CI en Windows |
| **A15** | Instalar sobre la versión actual | Mismos dispositivos emparejados y misma huella | CI en Windows y su PC |
| **A16** | Desinstalar | No quedan servicios, procesos ni reglas de cortafuegos | CI en Windows |

**Lo que no se puede comprobar sin usted:** GitHub ofrece Windows reales, y ahí se
instalan servicios y se prueban canales, pero no se pueden reiniciar a mitad de una prueba
ni tienen su pantalla de inicio. A1 a A4 solo valen en su PC. A7, A8, A11 y A12, solo en
su iPhone.

---

## 13. Qué puede ir haciendo mientras tanto

Todo esto es la fase 0 y no cambia nada en el PC:

1. Comparar la IP que muestra su router con la que ve Internet (apartado 8).
2. Mirar si su conexión tiene IPv6.
3. En Windows, "Administrar BitLocker": ¿está activo? ¿Pide un PIN **antes** de cargar Windows?
4. ¿El PC va por cable? ¿Tiene monitor siempre conectado? ¿Se suspende solo?
5. ¿Tiene acceso a un Mac?

---

## 14. Fuentes

- Escritorio seguro solo para `LocalSystem`: [DuplicateOutput](https://learn.microsoft.com/en-us/windows/win32/api/dxgi1_2/nf-dxgi1_2-idxgioutput1-duplicateoutput)
- Servicios aislados en la sesión 0: [Session 0 Isolation](https://techcommunity.microsoft.com/blog/askperf/application-compatibility---session-0-isolation/372361)
- Lanzar un proceso en la sesión del usuario: [WTSQueryUserToken](https://learn.microsoft.com/en-my/windows/win32/api/wtsapi32/nf-wtsapi32-wtsqueryusertoken) y [artículo de Microsoft](https://learn.microsoft.com/en-us/archive/blogs/winsdk/launching-an-interactive-process-from-windows-service-in-windows-vista-and-later)
- Límites del ratón y teclado simulados: [SendInput](https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-sendinput)
- Ctrl+Alt+Supr: [SendSAS](https://learn.microsoft.com/en-us/windows/win32/api/sas/nf-sas-sendsas)
- Ámbito de DPAPI: [Raymond Chen, Microsoft](https://devblogs.microsoft.com/oldnewthing/20240327-00/?p=109580)
- Secure Enclave solo con P-256: [Apple](https://developer.apple.com/documentation/security/protecting-keys-with-the-secure-enclave)
- Clave invalidada al cambiar la biometría: [ingeniero de Apple en el foro](https://developer.apple.com/forums/thread/774315)
- Caducidad de 7 días sin cuenta de pago: [Apple](https://developer.apple.com/support/compare-memberships/)
- TURN y STUN de Cloudflare: [precios](https://developers.cloudflare.com/realtime/sfu/pricing), [preguntas](https://developers.cloudflare.com/realtime/turn/faq/) y [servicio](https://developers.cloudflare.com/realtime/turn/)
- Túnel de Cloudflare: [guía](https://flaviocopes.com/cloudflare-tunnel/)
- Minutos de GitHub Actions: [GitHub](https://docs.github.com/en/billing/concepts/product-billing/github-actions)

Las páginas de Microsoft, Cloudflare y GitHub se han consultado a través del buscador,
porque este entorno no puede abrirlas; la de Apple sobre el Secure Enclave se ha leído
completa. **No se ha encontrado documentación** de si DPAPI funciona con la cuenta virtual
de un servicio. Se comprobó en la fase 2 que sí
([ADR-0026](architecture/ADR-0026-dos-servicios-y-agentes.md)). La captura actual en
`Winlogon` no se ha probado: ahí se usarán Desktop Duplication y GDI, que sí funcionan.
