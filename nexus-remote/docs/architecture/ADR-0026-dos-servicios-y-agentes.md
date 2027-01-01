# ADR-0026 · Dos servicios y un agente en cada escritorio

**Estado:** aceptada por el propietario el 31/12/2026. El núcleo y el Supervisor
existen como servicios, la entrada también, y hay instalador. **Nada está instalado en el
PC del propietario** · Completa el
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

## El Supervisor

Es el único con todos los privilegios, así que es el que menos hace (`crates/supervisor`):

- **No recibe órdenes.** Le cuenta al núcleo qué agente hay; su lista de mensajes de
  entrada está vacía, y si le llega algo corta.
- **Un solo programa**, el `nexus-agente.exe` que está a su lado, sin opciones, y solo en
  la sesión de **una** cuenta: la que se fija al instalarlo. En la de otra persona, nada.
- **Sin núcleo no hay agente.** Si cae el núcleo, el agente termina. Si cae el propio
  Supervisor, Windows termina al agente con él.
- Si el agente se cae lanza otro, esperando cada vez más (de 1 a 30 segundos) si dura
  poco.
- **No crea carpetas.** Escribe su registro solo si el instalador dejó la carpeta hecha y
  protegida: en `ProgramData` cualquiera puede crearla antes y desviar lo que escriba.

## El núcleo y la ventana

`crates/nucleo` es el mismo núcleo de la aplicación, arrancado por Windows. Su cuenta no
ve los archivos de la persona ni tiene escritorio; guarda su identidad y sus dispositivos
en una carpeta que solo lee él (y un administrador).

Si el servicio está instalado, la ventana de siempre deja de atender por su cuenta y
**le pregunta a él**. Si no lo está, funciona como hasta ahora. Nunca los dos a la vez.

Lo que se puede pedir es una lista cerrada (`PanelAsk`), por dos puertas:

| Puerta | Quién entra | Qué puede |
| --- | --- | --- |
| La de la persona | Su cuenta | Mirar, aceptar una sesión de un dispositivo ya autorizado, y **quitar**: revocar, cortar, parar |
| La de administrar | Un programa abierto como administrador | Además, **dar**: emparejar, ampliar permisos, compartir carpetas, cambiar de servidor o de puerto |

Lo decide Windows al abrir la puerta. Así, un programa cualquiera que corra con la cuenta
de la persona no puede autorizar un teléfono sin que ella acepte el aviso de Windows. La
ventana ofrece «Abrir como administrador» cuando hace falta. **Solo protege si los avisos
de Windows (UAC) están activados**: el instalador tendrá que comprobarlo y decirlo.

## La entrada

`crates/entrada`: la página que abre el teléfono y el servidor que lo pone en contacto con
el núcleo. Es lo que da a la red, así que tiene **su propia cuenta**, sin privilegios, que
no puede leer nada del núcleo. Una cuenta aparte es lo que se gana frente a dos servicios:
quien la comprometiera no tendría ni la clave del equipo ni la lista de dispositivos.

- **Solo escucha en el propio PC.** Desde fuera se llega por Tailscale.
- **Rechaza a quien Tailscale no identifica.** Si alguien activa Funnel, que lo abriría a
  todo Internet, cada petición de fuera recibe un «no», sin esperar a que nadie mire.
- **Solo conoce a este PC.** El instalador apunta su clave pública; no queda ningún testigo
  guardado con el que dar de alta otro.
- Sin Tailscale no se instala: con un dominio propio sigue sirviendo `iniciar-servidor.bat`.

## Instalar, actualizar y quitar

`crates/installer`, un programa que se vuelve a abrir pidiendo permiso a Windows.

- **El equipo sigue siendo el mismo.** Su clave está cifrada para la cuenta de la persona
  y el servicio tiene otra, así que nadie más que el servicio puede guardarla para sí. El
  instalador la abre y se la pasa por un canal local en el que solo entra un administrador
  y solo atiende el servicio. No toca el disco hasta que está cifrada, y se admite una sola
  vez: un equipo con identidad nunca la cambia.
- **Lo de la aplicación no se toca.** Se copia, y queda como copia de seguridad.
- **Se comprueba antes de darlo por bueno**: mismo equipo, mismos dispositivos, clave
  cifrada. Si algo falla, se deshace.
- **Actualizar guarda los programas de antes** hasta que los nuevos contestan. Puede ser el
  único camino para llegar al PC: una versión que no arranca no lo deja incomunicado.
- **Al quitarlo, la aplicación recibe lo del servicio**, no lo que tenía antes. Si no, un
  teléfono al que se le quitó el acceso mientras tanto volvería a entrar.
- **Pregunta a Windows dónde están sus carpetas**, no a las variables de entorno, que las
  cambia cualquier programa. La ventana, al pedir permiso de administrador, abre la copia de
  `Archivos de programa` y no la que esté en Descargas.
- **Las carpetas las crea ya cerradas.** Si en `ProgramData` hay una con ese nombre que no
  hizo un administrador, no sigue.
- El cortafuegos se abre solo para el núcleo, solo UDP y solo en redes privadas.

## Cómo se comprueba

`scripts/verificar-servicios.ps1` lo instala de verdad en una máquina de GitHub y lo
comprueba en cada cambio. El 1/1/2027, en Windows Server 2022 y 2025:

- Un servicio sin privilegios ve la pantalla real, mueve el ratón, copia, pega y descarga
  un archivo que con su cuenta no puede leer. Al matar al agente o reiniciar el núcleo,
  todo vuelve solo.
- El núcleo de verdad contesta a la ventana, su clave queda cifrada, al reiniciar es el
  mismo equipo con la misma configuración, y por la puerta de la persona no se puede dar
  acceso.
- El instalador, con un equipo usado con dos dispositivos: lo instala y es el mismo; se le
  quita uno y se actualiza, y no vuelve; una versión rota se deshace sola; y al quitarlo no
  quedan servicios, procesos, carpetas ni regla, y el dispositivo quitado sigue fuera.
- La entrada, con un Tailscale de mentira que contesta como el de verdad: da la página a un
  dispositivo de la red privada, la niega a uno de Internet y el núcleo entra sin testigo.

- El paquete que recibe el propietario (`scripts/verificar-en-windows.mjs`), con Edge como
  teléfono: se empareja con la aplicación, se instalan los servicios y **entra sin volver a
  emparejarse**, ve la pantalla y mueve el ratón. Otro dispositivo se empareja con acceso
  desatendido, sigue conectado al cerrar la ventana, y tras reiniciar los servicios vuelve a
  entrar sin que nadie toque el PC.

**Sin comprobar:** un iPhone de verdad contra los servicios, el Tailscale de verdad,
cambiar de una persona a otra con dos sesiones abiertas, el botón «Abrir como
administrador» en un Windows, el sonido (esas máquinas no tienen), un reinicio de verdad y
Windows 10 u 11.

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
