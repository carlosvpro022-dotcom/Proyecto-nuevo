# Auditoría técnica de NEXUS REMOTE — 27 de diciembre de 2026

Punto de partida: **uso exclusivamente privado, un solo propietario**, un PC con
Windows y sus propios dispositivos. Sin usuarios externos ni uso comercial.

Significado de cada estado:

- **Probado en Windows**: se ha ejecutado en Windows Server 2022 o 2025 reales, en
  máquinas virtuales de GitHub. No es lo mismo que el PC del propietario.
- **Probado**: ejecutado de verdad, pero en Linux.
- **Sin probar**: escrito y compilado; nadie lo ha visto funcionar.
- **Pendiente**: no existe.

> **Al terminar la fase 1** (27 de diciembre de 2026) quedan resueltos P-03, P-04, P-05,
> P-12, P-14, P-16, P-17, P-18, P-20 y P-22. El resto de este documento describe el
> estado **anterior** y se conserva como punto de comparación.

## 1. Diagnóstico general

La base es buena y no hace falta rehacer nada. La identidad, el emparejamiento, el
cifrado y los permisos están bien planteados, y el recorrido completo ya funciona en
un Windows real: abrir, emparejar, ver la pantalla y escribir.

Lo que falta para usarlo a diario no es un retoque. Hoy es una **aplicación que
funciona mientras alguien tiene la sesión de Windows abierta**. No es todavía un
acceso desatendido: no sobrevive a un reinicio, no pasa de la pantalla de bloqueo, no
se reconecta sola desde el teléfono y no hay cliente nativo.

| Parte | Tamaño | Valoración |
| --- | --- | --- |
| `crates/core` | 4.300 líneas, 111 pruebas | Sólido. Contratos y permisos. |
| `crates/security` | 3.800, 116 | Sólido. Usa Ed25519 de biblioteca, nada propio. |
| `crates/transport` | 3.100, 61 | Bien. Falta reiniciar ICE y medir la red. |
| `crates/file-transfer` | 3.300, 101 | Sólido. No hay cliente que lo use. |
| `crates/capture`, `input` | 3.800, 86 | Funcionan en Windows. No alcanzan la pantalla de bloqueo. |
| `crates/video` | 850, 17 | Funciona, con un derroche fácil de quitar (P-08). |
| `crates/clipboard`, `power`, `keyvault` | 1.600, 27 | Bien. |
| `crates/audio` | 470, 14 | Solo el contrato. No captura nada. |
| `server/signaling` | 6.000, 141 | Sólido. Pensado para más usuarios de los que hay. |
| `apps/windows-host` (Rust, Tauri, React) | 13.700, 234 | Completo. Aquí están los fallos de sesión. |
| `apps/web-client` | TypeScript | Pantalla, ratón y teclado. Nada más. |
| `apps/ios-client`, `server/relay`, `server/auth` | Un README | No existen. |

## 2. Problemas encontrados

### Corregidos durante la auditoría

| | Problema | Cómo se vio |
| --- | --- | --- |
| **P-01 · Crítico** | Ningún programa del paquete arrancaba en Windows (`0xC0000005`). Rust 1.101 cambió el almacenamiento por hilo en `windows-gnu`. | Mismo programa mínimo en Windows 2022: con 1.101 cae, con 1.100 funciona. Se vuelve a 1.100.1. |
| **P-02 · Crítico** | Con la pantalla quieta cinco segundos, la captura se daba por rota y se cortaba la imagen. | El diagnóstico fallaba en Windows 2022 y ahora pasa, con prueba nueva. |

### Pendientes, por gravedad

**Altos**

| | Problema | Dónde |
| --- | --- | --- |
| **P-03** | **Revocar un dispositivo no corta su sesión abierta**, y cambiarle los permisos tampoco le afecta hasta la siguiente. | `host.rs`, `runtime.rs` (`serve_session`) |
| **P-04** | Si se cae el servidor de señalización, o la conexión del teléfono con él, se cierra una sesión directa que funcionaba. | `runtime.rs`, `hub.rs` |
| **P-05** | Un error a mitad de sesión sale sin cerrarla: queda abierta en el historial y se pierde el enlace con el servidor. | `runtime.rs` |
| **P-06** | **No hay servicio de Windows.** Tras un reinicio nadie entra hasta que alguien inicie sesión en el PC, y si el propietario bloquea el PC a distancia, se queda fuera. | No existe |
| **P-07** | Reiniciar y apagar exigen pulsar en la ventana del PC. Es seguro, pero imposible para quien está fuera y vive solo. **Retirado el 31/12/2026**: el propietario lo excluyó. | Ya no existe |

**Medios**

| | Problema | Dónde |
| --- | --- | --- |
| **P-08** | El vídeo gasta de más. A 1080p, convertir el color tarda 24 ms y la propia biblioteca lo hace en 1,3 ms por otra función; y al 100 % se gastan 32 ms en "escalar" sin reducir nada. Para 60 FPS hay 16 ms en total. **Corregido el 30/12/2026.** Había además otra causa: las esperas cortas duraban 16 ms en Windows. En el PC del propietario, a 2560×1440, de 12 a 28 imágenes por segundo. | `video/encoder.rs`, `scale.rs` |
| **P-09** | La calidad adaptativa no existe: el perfil "Automático" y su opción no los usa nadie, y no se mide la red. **Hecho el 30/12/2026** ([ADR-0019](architecture/ADR-0019-calidad-segun-la-red.md)); a 1 Mbps se mueve con unos 50 ms de retraso en las pruebas. Falta probarlo en el PC y el iPhone del propietario. | `quality.rs` |
| **P-10** | El teléfono no se reconecta solo. Al cambiar de WiFi a datos hay que volver a conectar. **Hecho el 30/12/2026** ([ADR-0020](architecture/ADR-0020-volver-solo-tras-un-corte.md)), y probado por el propietario en su iPhone. | `sesion.ts` |
| **P-11** | Los movimientos del ratón van por un canal que espera a lo perdido: con mala red, el cursor se atasca. **Hecho el 30/12/2026** ([ADR-0021](architecture/ADR-0021-movimientos-del-raton-aparte.md)): perdiendo uno de cada diez paquetes ya no se para. Falta probarlo en el iPhone. | `transport` |
| **P-12** | Los intentos rechazados no quedan en el historial. "Visto por última vez" nunca se actualiza. Borrar un dispositivo borra su historial. | `store.rs` |
| **P-13** | Conectar o quitar un monitor a mitad de sesión no se detecta. **Hecho el 30/12/2026** ([ADR-0022](architecture/ADR-0022-varias-pantallas.md)), con un botón para cambiar de pantalla que el propietario ha probado. Falta desenchufar una de verdad. | `capture`, `input` |
| **P-14** | Un dispositivo desconocido puede registrarse en el servidor y llamar al PC. El PC lo rechaza siempre, pero no debería ni llegar. | `enrollment.rs` |
| **P-15** | Safari puede borrar la clave del teléfono tras siete días sin usar la página; habría que emparejar otra vez. No ocurre con la página añadida a la pantalla de inicio. | `identidad.ts` |
| **P-16** | Hay dependencias con avisos de seguridad (`serde_json`, `url`, `cookie`, `curve25519-dalek`) y Vite, que solo se usa al desarrollar. No se ha encontrado una vía para explotarlos aquí. El de `curve25519` no aplica a cómo se compila. | `Cargo.lock`, `package.json` |

**Bajos**

- **P-17** Nada impide abrir dos veces la aplicación.
- **P-18** Falta un botón para cortar solo la sesión activa sin dejar de atender.
- **P-19** Si otro programa ocupa el puerto 80, Caddy no arranca, y el mensaje es técnico.
- **P-20** El README habla de 8 ADR y hay 14, y no cita cuatro crates. La matriz del
  panel marca como "sin probar" cosas que ya se han visto en Windows.
- **P-22** En Windows Server 2025, cerrar la ventana del servidor no lo detuvo en la
  prueba. Puede ser cosa de cómo la cierra la prueba con la terminal nueva, la misma de
  Windows 11. Sin aclarar.
- **P-21** El repositorio es público. No contiene secretos, pero un proyecto privado
  debería estar en uno privado.

## 3. Lo que realmente funciona

| Función | Estado | Detalle |
| --- | --- | --- |
| Captura de pantalla | **Probado en Windows** | Una pantalla de 1024×768. Varios monitores, sin probar. |
| Codificar y transmitir vídeo | **Probado en Windows** | 29 FPS de 30 a 870×652. 60 FPS, 1080p o más: sin probar. |
| Ratón y teclado | **Probado en Windows** | El cursor va al punto pedido, y un clic y "ñandú €" llegan a otra ventana. |
| Clave del PC cifrada (DPAPI) | **Probado en Windows** | |
| Emparejar y comparar huellas | **Probado en Windows** | Con Edge haciendo de teléfono. |
| Atender sola al reabrir la aplicación | **Probado en Windows** | |
| Escribir el portapapeles y bloquear el PC | **Probado en Windows** | Desde pruebas, no desde un teléfono. |
| WebRTC, autenticación mutua y permisos | **Probado** | También en Windows, en el mismo equipo. |
| Entre dos redes, sin TURN | **Probado** | Simulado, con un operador que cambia los puertos. |
| Transferencia de archivos | **Probado** | Con SHA-256. Desde el teléfono, descargar (31/12/2026); subir, no hay botón. |
| Reconexión del PC con el servidor | **Probado** | |
| Servidor en casa: configurar, cortafuegos, arranque | **Probado en Windows** | Con TLS, usando un certificado de prueba. |

En Windows real pasan las 948 pruebas que allí se ejecutan. En Windows Server 2025 la
aplicación se abre, pero la prueba no logró manejarla: el recorrido completo solo está
visto en el 2022, donde pasa entero.

**No probado nunca:** el PC del propietario, un iPhone o iPad real, Safari, su router,
DuckDNS, un certificado de Let's Encrypt, una red móvil real y un servidor TURN.

## 4. Lo que está incompleto

| Función | Qué falta |
| --- | --- |
| Acceso desatendido | Servicio de Windows, pantalla de bloqueo y permisos elevados (UAC). |
| Reconexión desde el teléfono | Hecha el 30/12/2026 (P-10). |
| Calidad adaptativa | Hecha el 30/12/2026 (P-09). |
| Archivos en el teléfono | Subir. Descargar, hecho el 31/12/2026. Copiar y pegar no va bien en Safari. Reiniciar y apagar, excluido por el propietario. Pantallas y portapapeles, hechos el 31/12/2026. |
| Reiniciar y apagar a distancia | Nada: excluido por el propietario, y retirado el 31/12/2026. |
| Audio | Hecho el 31/12/2026 ([ADR-0025](architecture/ADR-0025-sonido-del-pc.md)). El propietario lo oye en su iPad. |
| Codificar con la tarjeta gráfica | Todo. Hoy es solo procesador. |
| Cliente nativo de iPhone y iPad | Todo. |
| TURN | La configuración está escrita; nunca se ha ejecutado. |
| Instalador y actualizaciones | Todo. Hoy es una carpeta. |

## 5. Seguridad

| Aspecto | Valoración |
| --- | --- |
| Autenticación mutua | **Buena.** Ed25519 atado a las huellas DTLS. Un servidor manipulado no puede ponerse en medio. |
| Clave privada del PC | **Buena.** DPAPI, ligada a la cuenta de Windows. |
| Clave del teléfono | **Aceptable.** No se puede extraer desde la página, pero no está en el Secure Enclave ni pide Face ID. La nativa lo resuelve. |
| Cifrado de extremo a extremo | **Bueno.** DTLS-SRTP. Ni la señalización ni TURN ven el contenido. |
| Accesos no autorizados | **Bueno.** Todo denegado por omisión, límite de intentos, y la decisión siempre es del PC. |
| Permisos por dispositivo | **Buenos**, pero no se aplican a la sesión en curso (P-03). |
| Gestión de sesiones | **Mejorable** (P-04, P-05, P-12). |
| Archivos | **Buena.** Solo carpetas elegidas, ninguna por omisión, y verificación completa. |
| Acceso desatendido | **Bien protegido, pero incompleto** (P-06). Se concede por dispositivo. |
| Revocación | **Insuficiente** (P-03). Con un teléfono robado, es lo que más importa. |

**El riesgo principal con un solo propietario es un teléfono robado y desbloqueado.**
Hoy, quien lo tenga entra. Lo reducen P-03 y pedir Face ID al abrir la aplicación.

## 6. Qué puede ir directo y qué necesita servidor

| Componente | Camino |
| --- | --- |
| Pantalla, audio, ratón, teclado, archivos, portapapeles | **Directo**, de dispositivo a PC, cifrado. |
| Encontrarse e intercambiar direcciones | **Señalización.** Muy ligera: cabe en el propio PC. |
| Conocer la dirección pública | **STUN**, prescindible con el puerto abierto en el router. |
| Retransmitir si no hay camino directo | **TURN**, solo en los casos de abajo. |

Con una IP pública en casa y el puerto UDP 51820 abierto **no hace falta TURN ni
ningún servidor de pago**. La excepción es que el operador comparta la IP (CGNAT) o
que una red concreta bloquee UDP. En ese orden:

1. Pedir al operador una IP pública. A menudo es gratis o cuesta poco.
2. Un TURN gestionado, que retransmite cifrado, sin ver el contenido. (Aquí decía que
   Cloudflare regala 1.000 GB al mes. Sus páginas no coinciden: hay que verlo en la
   cuenta antes de contar con ello.) La señalización también tendría que salir del PC.
3. Un servidor pequeño propio con señalización y Coturn.

Límite de tener el servidor en el propio PC: si se apaga, no se puede encender desde
fuera. Haría falta otro aparato en casa que lo despierte.

**Qué simplificar:** nada que obligue a rehacer. Basta con que el servidor solo admita
los dispositivos ya emparejados (P-14) y bajar los topes, hoy de 4.096 dispositivos.

## 7. Plan por etapas

Cada etapa se entrega probada antes de empezar la siguiente. El orden sigue las
prioridades del propietario, salvo que **la sesión ha de ser firme antes que el
servicio de Windows**: sin nadie delante del PC, un fallo de sesión deja sin acceso.

| Etapa | Qué incluye | Prioridades | Qué necesita |
| --- | --- | --- | --- |
| **1. Control y sesión firme** | P-03, P-04, P-05, P-12, P-14, P-16, P-17, P-18, P-20, P-22 | 1, 2, 12 | Nada |
| **2. Fluidez** | P-08, P-09, P-11 | 5, 10 | Nada. Medir en su PC |
| **3. Reconexión** | P-10, P-13: seguir al cambiar de red y de monitores | 9, 11 | Nada |
| **4. Desatendido de verdad** | P-06: servicio, pantalla de bloqueo, instalador | 2, 3, 13, 14 | Su PC para probar |
| **5. Funciones en el teléfono** | Archivos, portapapeles, monitores, calidad y energía | 7, 8, 9, 14 | Un iPhone |
| **6. Audio** | WASAPI, Opus y pista de audio | 6 | Su PC |
| **7. Cliente nativo** | Swift, Secure Enclave, Face ID | 4 | Un Mac con Xcode. Con cuenta gratuita se reinstala cada 7 días; la de pago cuesta 99 USD al año |

La etapa 4 cambia la arquitectura (un servicio con más privilegios que la ventana) y
llevará su propio diseño para aprobar antes de escribirla. El cliente web se conserva:
sirve desde ya y su protocolo es el mismo que usará el nativo.

## 8. Pruebas para validar cada cambio

| Cambio | Prueba |
| --- | --- |
| P-03 Revocación | Con una sesión abierta, revocar: vídeo y control se cortan en menos de un segundo. Quitar solo el teclado: deja de escribir y sigue viéndose. |
| P-04 Señalización | Matar el servidor durante una sesión: la imagen sigue. |
| P-05 Errores | Forzar un fallo en cada paso: la sesión queda cerrada y el PC sigue localizable. |
| P-12 Historial | Un intento rechazado aparece; borrar un dispositivo conserva su historial. |
| P-14 Servidor | Un dispositivo sin emparejar no logra que el PC reciba nada, y emparejar uno nuevo sigue funcionando. |
| P-08 Vídeo | Imagen igual a la de antes y tiempo por fotograma medido en Windows. |
| P-09, P-11 Red | Limitar a 1 Mbps con un 5 % de pérdida: la imagen baja de calidad, el cursor no se atasca y al volver la red se recupera. |
| P-10 Reconexión | Cambiar de red a mitad de sesión: vuelve sola, sin emparejar ni aceptar. |
| P-13 Monitores | Quitar y poner una pantalla durante la sesión. |
| P-06 Servicio | Reiniciar el PC y entrar desde el teléfono sin que nadie lo toque. Bloquear y desbloquear a distancia. |
| P-07 Energía | Retirada. La orden de reiniciar o apagar se rechaza y no hace nada. |
| Audio | Un tono conocido llega al otro lado, sin desfase con la imagen. |
| Nativo | Todo lo anterior en un iPhone y un iPad reales. |

Cada etapa repite lo automático (formato, avisos, pruebas en Linux y Windows, dos
redes simuladas) y **usa el paquete exacto en un Windows real antes de entregarlo**.
Es lo que ha destapado P-01 y P-02, que en Linux y Wine no se veían.
