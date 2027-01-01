# ADR-0026 · Dos servicios y un agente en cada escritorio

**Estado:** aceptada por el propietario el 31/12/2026. El núcleo ya está separado; los
servicios son la fase 3 y **no existen todavía** · Completa el
[ADR-0002](ADR-0002-rust-y-tauri.md)

## Contexto

Hoy todo vive en una ventana: si nadie ha iniciado sesión en Windows, no hay acceso. El
objetivo es entrar desde el teléfono con el PIN en la pantalla de inicio de sesión.

Windows solo deja ver y manejar esa pantalla a un programa del sistema (`LocalSystem`),
que manda en todo el PC. El mismo programa no debería leer además lo que llega de
Internet.

## Decisión

| Pieza | Cuenta | Hace | No hace |
| --- | --- | --- | --- |
| **Núcleo** | Virtual, sin privilegios | Red, identidad, permisos, sesión | Capturar, tocar archivos de la persona, lanzar programas |
| **Supervisor** | `LocalSystem` | Lanzar y vigilar agentes | Abrir red, interpretar nada que venga de fuera |
| **Agentes** | La persona, o `LocalSystem` en la pantalla de bloqueo | Capturar y manejar **su** escritorio | Decidir permisos, guardar claves |

El núcleo se separa de la ventana en `crates/host` **sin reescribirlo**: la aplicación de
siempre lo usa igual, y sigue siendo el respaldo.

## Lo que se ha comprobado

El 1/1/2027, en máquinas de GitHub de usar y tirar, con una sonda que no forma parte del
producto (rama `claude/sonda-windows`, carpeta `servicio`):

| Pregunta | Server 2025 | Server 2022 |
| --- | --- | --- |
| ¿Una cuenta virtual puede cifrar con DPAPI, y descifrarlo en otro arranque? | Sí | Sí |
| ¿Y si se borra el servicio y se crea otra vez con el mismo nombre? | Sí | Sí |
| ¿Puede descifrarlo un administrador con su cuenta? | No | No |
| ¿Esa cuenta puede leer archivos de la persona o escribir en `Windows` y `Archivos de programa`? | No | No |
| ¿Basta con un solo privilegio (`SeChangeNotifyPrivilege`), y con red? | Sí | Sí |
| ¿El sistema puede lanzar un programa en la sesión con pantalla, como la persona y como sistema? | Sí | Sí |
| Pantalla bloqueada: ¿ve algo el programa de la persona? | No | No |
| ¿Y el del sistema, y mueve el ratón? | Sí | Sí |
| ¿Puede teclear la contraseña y entrar? | **Sí** | **Sin demostrar**: el campo no llegó a dibujarse |

Dos cosas que la fase 4 tiene que resolver:

- **Desktop Duplication da una imagen vacía si no cambia nada en la pantalla.** Una
  pantalla de bloqueo puede estar quieta. GDI la dio siempre: hace falta una primera
  imagen por ese camino.
- **Un Intro de más envía una contraseña vacía**, y Windows lo cuenta como un fallo. El
  programa nunca debe pulsar teclas por su cuenta ahí.

Un límite: un administrador siempre puede hacerse con todo lo del PC. Lo comprobado es
que no le basta con abrir el archivo de la clave.

**No se ha comprobado:** un reinicio de verdad, el PC del propietario, UAC, ni entrar con
PIN en lugar de contraseña. Van en las fases 3 y 4.

## Alternativas descartadas

- **Un solo servicio del sistema.** Más sencillo, pero un fallo en la parte que lee de
  Internet daría el control completo del PC.
- **Una tarea al iniciar sesión.** No sirve antes de entrar.
- **Inicio de sesión automático de Windows.** Deja el PC abierto y la contraseña
  recuperable.

## Consecuencias

- Las piezas hablan por un canal dentro del PC, que tiene que saber quién hay al otro
  lado ([ADR-0027](ADR-0027-canal-local.md)).
- No es una barrera absoluta: quien controle el núcleo podría manejar la pantalla a
  través de los agentes. Por eso la pantalla de bloqueo tendrá su propio permiso.
