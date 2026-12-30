# ADR-0017 · Entrar por una red privada de Tailscale

**Estado:** aceptada por el propietario · **Fecha:** 2026-12-30

## Contexto

Para entrar desde fuera sin alquilar nada había que abrir tres puertos en el router.
El del propietario (Askey RTF8225VW, de Movistar) no ofrece UPnP y pide un usuario de
soporte para llegar a esa pantalla. Abrir puertos dependía de una llamada al operador.

## Decisión

Se admite una segunda forma de llegar al PC: **Tailscale**, una red privada solo entre
los dispositivos del propietario. La elige el nombre del servidor: si acaba en `.ts.net`,

- `configurar-servidor` no prepara Caddy, no toca el cortafuegos y pide a Tailscale que
  comparta `127.0.0.1:8443` dentro de esa red (`tailscale serve`);
- `iniciar-servidor` arranca solo el servidor, y **se niega** si Tailscale tiene activado
  *Funnel*, que publicaría lo mismo en todo Internet;
- `comprobar-servidor` mira esas dos cosas y el certificado.

El programa no cambia. El emparejamiento, la huella y el cifrado de la sesión son los
mismos, y siguen haciendo falta: estar en la red no da acceso al PC.

## Qué cambia respecto al ADR-0006

Aquel decidió no depender de terceros. Esto introduce uno, por decisión expresa del
propietario:

- **Qué sabe Tailscale:** los dispositivos, sus direcciones y cuándo se conectan. No el
  contenido, que va cifrado entre los dos extremos aunque pase por sus servidores.
- **Qué pasa si roban esa cuenta:** quien entre puede meter un equipo en la red y llegar
  al servidor, como llegaría cualquiera con los puertos abiertos. Le falta emparejarse.
- **Si Tailscale deja de funcionar**, no se entra desde fuera. Queda el otro camino.
- El nombre del equipo aparece en el registro público de certificados.

## Alternativas

- **Abrir puertos con DuckDNS y Caddy.** Sigue disponible y sin cambios.
- **Un servidor alquilado.** Cuesta dinero y mantenimiento.
- **Túnel de Cloudflare.** Descifra el tráfico web: podría alterar la página.

## Pruebas

`scripts/verificar-red-privada.mjs` prueba los guiones con un Tailscale de mentira.
