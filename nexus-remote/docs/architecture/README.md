# Decisiones de arquitectura

Cada archivo `ADR-NNNN-*.md` recoge una decisión técnica: qué se decidió, por
qué, qué alternativas se descartaron y qué consecuencias tiene.

El formato es deliberadamente corto. Un ADR no documenta cómo funciona el
código —para eso está el código y sus comentarios—, sino **por qué es así y no
de otra manera**, que es lo que se pierde con el tiempo.

| ADR | Decisión | Estado |
| --- | --- | --- |
| [0001](ADR-0001-monorepositorio.md) | Monorepositorio con workspace de Cargo | Aceptada |
| [0002](ADR-0002-rust-y-tauri.md) | Rust y Tauri para el host de Windows | Aceptada |
| [0003](ADR-0003-transporte-webrtc.md) | WebRTC para medios y control | Aceptada |
| [0004](ADR-0004-identidad-criptografica.md) | Ed25519 por dispositivo y autenticación mutua | Aceptada |
| [0005](ADR-0005-cliente-apple-nativo.md) | Cliente Apple nativo en SwiftUI | Aceptada |
| [0006](ADR-0006-infraestructura-propia.md) | Infraestructura propia con Coturn | Aceptada |
| [0007](ADR-0007-verificacion-multiplataforma.md) | Cómo se verifica código que no se puede ejecutar aquí | Aceptada |
| [0008](ADR-0008-sin-datos-simulados.md) | Nada de datos simulados en la interfaz | Aceptada |
| [0009](ADR-0009-atadura-de-sesion.md) | La sesión se ata a la huella DTLS del otro extremo | Aceptada |
| [0010](ADR-0010-emparejamiento-por-red.md) | El servidor no retransmite códigos de emparejamiento | Aceptada |
| [0011](ADR-0011-directorio-de-identidades.md) | El servidor conoce identidades, no permisos | Aceptada |
| [0012](ADR-0012-transferencia-de-archivos.md) | Los archivos van por su propio canal binario y el destino se publica verificado | Aceptada |
| [0013](ADR-0013-confirmacion-en-el-host.md) | El token de confirmación nace sin validez: solo vale si una persona lo aprueba en el PC | Retirada: era para reiniciar y apagar |
| [0014](ADR-0014-bombeo-de-pantalla.md) | La pantalla se pide, se bombea en su propio hilo y nunca se tira un fotograma | Aceptada |
| [0015](ADR-0015-lista-de-conocidos.md) | El servidor sabe a quién conoce cada PC, y para a los demás | Aceptada |
| [0016](ADR-0016-sesion-independiente-del-servidor.md) | Una sesión abierta no depende del servidor | Aceptada |
| [0017](ADR-0017-red-privada-de-tailscale.md) | Entrar por una red privada de Tailscale | Aceptada |
| [0018](ADR-0018-codificador-de-la-tarjeta-grafica.md) | El vídeo lo codifica la tarjeta gráfica, si la hay | Aceptada |
| [0019](ADR-0019-calidad-segun-la-red.md) | La calidad se ajusta sola a la red | Aceptada |
| [0020](ADR-0020-volver-solo-tras-un-corte.md) | El teléfono vuelve solo tras un corte | Aceptada |
| [0021](ADR-0021-movimientos-del-raton-aparte.md) | Los movimientos del ratón van por su propio canal | Aceptada |
| [0022](ADR-0022-varias-pantallas.md) | Varias pantallas, y que cambien durante la sesión | Aceptada |
| [0023](ADR-0023-copiar-y-pegar.md) | Copiar y pegar texto entre el teléfono y el PC | Aceptada |
| [0024](ADR-0024-archivos-en-el-telefono.md) | Ver y descargar archivos del PC en el teléfono | Aceptada |
| [0025](ADR-0025-sonido-del-pc.md) | Oír en el teléfono lo que suena en el PC | Aceptada |
| [0026](ADR-0026-dos-servicios-y-agentes.md) | Dos servicios y un agente en cada escritorio | Aceptada, sin construir |
| [0027](ADR-0027-canal-local.md) | Un canal dentro del PC que sabe quién hay al otro lado | Aceptada |
| [0028](ADR-0028-mando-de-juego.md) | Jugar en el PC con un mando conectado al iPad | Aceptada |
