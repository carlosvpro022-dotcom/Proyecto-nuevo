# Informe de la fase 1 · Sesión firme

**27 de diciembre de 2026** · rama `feat/nexus-remote` · de `6c6751f` a `61966cb`

Contiene solo lo autorizado. La fase 2 no se ha empezado.

## 1. Cambios y criterios de aceptación

| Punto | Antes | Ahora | Commit |
| --- | --- | --- | --- |
| **P-16** dependencias | 6 avisos de seguridad en Rust y 1 crítico en npm | 0 y 0. Quedan 3 avisos que no son vulnerabilidades: dos bibliotecas sin mantenimiento (`chrono`, `proc-macro-error`) y un defecto de `glib`, que solo se usa en Linux | `1c83bf6` |
| **P-17** instancia única | Se podía abrir dos veces sobre los mismos datos | La segunda enseña la que ya estaba | `dcc9af0` |
| **P-05** cierre ante errores | Un fallo dejaba la sesión abierta en el historial y tiraba el enlace | Una sola salida ordenada. Al arrancar se cierran las que quedaron a medias | `4068a1a` |
| **P-03** revocar y permisos | No afectaba a la sesión en curso | Corta en menos de 1 s. Quitar un permiso detiene lo que dependía de él y suelta las teclas | `5064372` |
| **P-18** cortar la sesión | No existía | Botón «Cortar la sesion» en el Panel | `28ea20b` |
| **P-04** señalización | Si caía el servidor, caía la sesión | La sesión sigue y el PC reconecta por detrás | `8da0f8c` |
| **P-12** historial | No anotaba rechazos; borrar un dispositivo borraba su historial | Anota rechazos y «última conexión»; borrar conserva lo que hizo | `1f4253f` |
| **P-14** desconocidos | Llegaban al PC, que los rechazaba | Los para el servidor. El PC sigue comprobándolo todo | `fb1e384` |
| **P-22** cierre del servidor | Fallaba la comprobación en Windows 2025 | Era la prueba. Se corrigió además un hueco real: si la ventana se mata de golpe, ya no quedan programas abiertos | `02639e4` |
| **P-20** documentación | Desfasada | Al día, con las decisiones del propietario | `bdb77e1` |

Dos commits más solo tocan las pruebas en Windows: `e04f09b` y `61966cb`.

| Criterio | Resultado |
| --- | --- |
| Las pruebas originales siguen pasando | Sí, con **dos cambiadas a propósito** (apartado 3) |
| Hay pruebas nuevas de lo corregido | Sí, 38 más en Linux |
| Revocar corta en menos de 1 segundo | Sí, medido con una sesión WebRTC real |
| Los permisos se aplican al momento | Sí |
| La sesión sobrevive a perder el servidor | Sí, también en Chromium con la imagen en marcha |
| Los no emparejados no inician sesión | Sí. Su petición no llega al PC |
| Los errores no dejan sesiones ni recursos abiertos | Sí, con fallos provocados al negociar, al resolver la dirección y al parar |
| El historial refleja accesos y rechazos | Sí, con un matiz: los de **desconocidos** quedan en el registro del servidor, no en el PC |
| La aplicación actual sigue operativa | Sí. Actualizar sobre los datos anteriores conserva emparejamientos e historial, visto en Windows |
| La documentación refleja lo verificado | Sí |

## 2. Pruebas

| Dónde | Inicial | Final |
| --- | --- | --- |
| Linux | 961 bien, 0 fallos, 1 omitida | 999 bien, 0 fallos, 1 omitida |
| **Windows real** (máquinas de GitHub) | 948 bien, 0 fallos, 3 omitidas | 986 bien, 0 fallos, 3 omitidas en `fb1e384`; la del último commit, en curso |
| Paquete en Windows Server 2022 | Pasa | Pasa |
| Paquete en Windows Server 2025 | **Fallaba** | Pasa |
| Dos redes simuladas | Pasa | Pasa en `fb1e384`; la del último commit, en curso |

La omitida en Linux espera más de 90 segundos a propósito y se ejecuta aparte.

El paquete que se entrega se ha usado, **los mismos archivos**, en Windows Server 2022 y
2025: abrir, emparejar, ver la pantalla a 29 imágenes por segundo, ratón y teclado.

**Fallo visto por el camino.** En una ejecución falló «las dos huellas coinciden», con el
paquete anterior. Se reprodujo: la prueba leía la huella antes de que la página la
escribiera. Está corregida, y ahora enseña las dos si no coinciden.

**No probado:** su PC, un iPhone o iPad real, Safari, su router, DuckDNS, Let's Encrypt,
una red móvil real y TURN. Windows Server no es su PC.

## 3. Lo que conviene saber

- **Pruebas cambiadas.** Una exigía que borrar un dispositivo borrase su historial, y
  ahora exige lo contrario, porque es lo aprobado. Otra prohibía dar por probado lo de
  Windows, y ahora obliga a decir dónde se probó y qué falta.
- **Protocolo.** Tres añadidos opcionales: aviso de permisos cambiados, aviso de que el
  otro perdió el servidor, y lista de conocidos. Versiones distintas se siguen
  entendiendo.
- **Base de datos.** Se actualiza al abrir y deja una copia al lado, `nexus-host.db.v1`.
  La versión anterior de la aplicación puede seguir abriéndola.
- Quitar el permiso de ver la pantalla **acaba la sesión**.
- Reiniciar y apagar no se han tocado. Tampoco se han añadido servicios, agentes,
  Winlogon, UAC ni cliente iOS.

## 4. Pendiente y riesgos

| | Detalle |
| --- | --- |
| **Reiniciar y apagar** | Ya estaban escritos antes de excluirlos. Exigen aprobarlo en el PC. Falta decidir si se retiran |
| **Teléfono robado y desbloqueado** | Puede entrar hasta que se revoque. Lo resuelve Face ID, en la fase 6 |
| **Corte sin despedida** | Si el teléfono desaparece sin cerrar, el PC tarda hasta 30 s en liberarse para **otro** dispositivo. El mismo puede volver a entrar enseguida |
| **Cambiar de WiFi a datos** | Hay que volver a conectar (P-10, fase 5) |
| **Emparejar uno nuevo** | Un atacante podría ocupar los 16 sitios de desconocidos e impedirlo mientras dure. Los ya emparejados no lo notan |
| **Repositorio público** (P-21) | No contiene secretos. Pasarlo a privado limita los minutos gratuitos de GitHub |
| **Rama `claude/sonda-windows`** | Solo sirvió para probar en Windows. Se puede borrar |

## 5. Recomendación para la fase 2

No empezarla todavía. Antes, la **fase 0**, que no necesita código: probar este paquete en
su PC y saber si su conexión tiene IP pública. Si algo falla en su PC, conviene saberlo
antes de mover el núcleo a un servicio.

Después, la fase 2 tal como está en la
[arquitectura](NEXUS-REMOTE-ARQUITECTURA-OBJETIVO.md): primero pruebas mínimas de lo
dudoso en Windows, y luego separar el núcleo sin cambios visibles. Necesita además la
decisión D2, dos servicios separados en vez de uno.

## 6. Archivos modificados

- `.github/workflows/nexus-remote.yml`
- `Cargo.lock`
- `README.md`
- `apps/web-client/package-lock.json`
- `apps/web-client/package.json`
- `apps/web-client/src/main.ts`
- `apps/web-client/src/sesion.ts`
- `apps/windows-host/package-lock.json`
- `apps/windows-host/package.json`
- `apps/windows-host/src-tauri/examples/volcado_ui.rs`
- `apps/windows-host/src-tauri/src/commands.rs`
- `apps/windows-host/src-tauri/src/cut.rs` (nuevo)
- `apps/windows-host/src-tauri/src/files.rs`
- `apps/windows-host/src-tauri/src/host.rs`
- `apps/windows-host/src-tauri/src/instance.rs` (nuevo)
- `apps/windows-host/src-tauri/src/lib.rs`
- `apps/windows-host/src-tauri/src/runtime.rs`
- `apps/windows-host/src-tauri/src/session.rs`
- `apps/windows-host/src-tauri/src/store.rs`
- `apps/windows-host/src-tauri/src/supervisor.rs`
- `apps/windows-host/src-tauri/src/uplink.rs` (nuevo)
- `apps/windows-host/src/App.tsx`
- `apps/windows-host/src/api.ts`
- `apps/windows-host/src/views/Atender.tsx`
- `apps/windows-host/src/views/Dashboard.tsx`
- `apps/windows-host/src/views/Devices.tsx`
- `apps/windows-host/src/views/Pendientes.tsx`
- `apps/windows-host/src/views/Security.tsx`
- `crates/core/src/protocol/control.rs`
- `crates/core/src/protocol/signaling.rs`
- `crates/transport/Cargo.toml`
- `crates/transport/src/client.rs`
- `docs/NEXUS-REMOTE-ARQUITECTURA-OBJETIVO.md`
- `docs/architecture/ADR-0003-transporte-webrtc.md`
- `docs/architecture/ADR-0004-identidad-criptografica.md`
- `docs/architecture/ADR-0007-verificacion-multiplataforma.md`
- `docs/architecture/ADR-0011-directorio-de-identidades.md`
- `docs/architecture/ADR-0013-confirmacion-en-el-host.md`
- `docs/architecture/ADR-0015-lista-de-conocidos.md` (nuevo)
- `docs/architecture/ADR-0016-sesion-independiente-del-servidor.md` (nuevo)
- `docs/architecture/README.md`
- `docs/auditoria-2026-12.md`
- `docs/deployment/probar-en-windows.md`
- `docs/security/README.md`
- `infrastructure/windows/iniciar-servidor.ps1`
- `scripts/verificar-cliente-web.mjs`
- `scripts/verificar-en-windows.mjs`
- `scripts/verificar-guiones-windows.ps1`
- `scripts/verificar-panel.mjs`
- `server/signaling/src/audit.rs`
- `server/signaling/src/enrollment.rs`
- `server/signaling/src/hub.rs`
- `server/signaling/src/ws.rs`
- `tests/tests/comun/mod.rs`
- `tests/tests/recorrido_emparejamiento.rs`
- `tests/tests/senalizacion.rs`
- `tests/tests/sesion_firme.rs` (nuevo)
