# ADR-0027 · Un canal dentro del PC que sabe quién hay al otro lado

**Estado:** aceptada. Construido y probado; **todavía no lo usa ninguna pieza**, porque
los servicios son la fase 3 · Completa el
[ADR-0026](ADR-0026-dos-servicios-y-agentes.md)

## Contexto

Con dos servicios y un agente, lo que hoy es una llamada dentro de un programa pasa a ser
un mensaje entre procesos con cuentas distintas. Uno de ellos manda en todo el PC.
Cualquier programa podría intentar hablarle, o hacerse pasar por él.

## Decisión

Tuberías con nombre de Windows, con tres barreras (`crates/local-channel`):

| Barrera | Cómo |
| --- | --- |
| **Quién puede abrirlo** | La lista de acceso nombra cuentas concretas, sin «todos» ni «administradores». La red se rechaza dos veces: por la tubería y por la lista. Crearla falla si el nombre ya existe |
| **Quién hay al otro lado** | Los dos extremos preguntan a Windows por el proceso antes de leer o escribir: el que se acaba de lanzar, o el que consta para ese servicio. A un extraño se le despide, se anota y se sigue esperando |
| **Qué puede pedir** | Cada canal lleva en su tipo lo que recibe y lo que envía. Lo que no está en la lista, o trae un campo de más, lo cierra |

Además:

- **El nombre nunca queda libre.** Atiende a uno cada vez, y la tubería del siguiente se
  crea antes de soltar la anterior. Quien entra no tiene permiso para crear otra: ese
  permiso va dentro del de «escribir» de Windows, y por eso se pide uno más estrecho.
- **El tamaño se mira antes de reservar memoria.**
- **Por aquí pasarán las teclas del PIN.** Los mensajes se borran de la memoria y los
  errores nunca citan el contenido.
- **Quien entra se identifica, pero no se deja suplantar.** El otro extremo puede saber
  qué cuenta es, no actuar en su nombre.

## Lo que se ha comprobado

El 1/1/2027, en Windows Server 2025 y 2022, con un servicio sin privilegios, otro del
sistema y un agente lanzado en la sesión con pantalla (rama `claude/sonda-windows`,
carpeta `canal`). El núcleo pudo comprobar a los otros dos **con un solo privilegio**. Un
intruso con la **misma cuenta y el mismo programa** que el agente no pudo abrir el canal
del supervisor ni crear otro igual que el del agente, y de este fue despedido; después
entró el agente de verdad.

Las pruebas de `crates/local-channel` cubren además el nombre ocupado por otro, la entrada
por la red y los mensajes malformados.

## Alternativas descartadas

- **Un puerto en `127.0.0.1`.** Cualquier programa del PC puede abrirlo, y Windows no
  dice con qué cuenta.
- **Una contraseña compartida entre las piezas.** Habría que guardarla en algún sitio, y
  Windows ya sabe quién es cada proceso.
- **Comprobar la firma del ejecutable.** No hay certificado (decisión pendiente). Lo que
  se exige es más estrecho: no «un programa nuestro», sino ese proceso.

## Consecuencias

- Un programa malicioso que ya corra con la cuenta de la persona puede meterse **dentro**
  del agente y usar su canal. No gana más de lo que ya tenía, pero el canal no lo evita.
- Identificar al agente por su número de proceso solo vale mientras quien lo lanzó lo
  tenga abierto: si no, Windows podría dar ese número a otro. Lo hará el Supervisor.
- Falta un plazo para quien entra y no dice nada. Depende de cada canal y va con ellos.
- Las órdenes concretas de cada canal se escriben en la fase 3, con las piezas que las
  usan. Los mensajes son JSON; si el vídeo pasa por aquí, necesitará otro formato.
