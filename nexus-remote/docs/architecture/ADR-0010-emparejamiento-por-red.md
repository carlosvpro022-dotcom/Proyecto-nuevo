# ADR-0010 · Emparejar por la red, comparando la huella

**Estado:** aceptada · **Fecha:** 2026-11-03 · **Revisada:** 2026-12-27

## Contexto

Un dispositivo nuevo tiene que quedar autorizado en el PC sin que nadie más
pueda colarse, y el único camino entre los dos pasa por un servidor en el que
**no se confía** ([ADR-0009](ADR-0009-atadura-de-sesion.md)).

El diseño anterior era un código de ocho caracteres que el dispositivo
presentaba al PC. Tenía un problema de fondo: el código viajaría por el servidor,
y con unos 40 bits ni siquiera un verificador derivado lo protege bien. Un
servidor comprometido podría emparejarse él mismo, y desde ese momento sería un
dispositivo legítimo que ninguna defensa posterior distinguiría. Por eso no se
transportaba, y por eso no se podía emparejar nada.

## Decisión

**Lo que autoriza no es un secreto: es una persona comparando la huella de la
clave del dispositivo en las dos pantallas.** Es el mecanismo que usan SSH,
Signal y Bluetooth. No hay código, así que no hay código que robar.

1. En el PC se abre una ventana de cinco minutos, eligiendo antes los permisos.
   El QR es un enlace a la página del propio servidor con cuatro datos: la
   dirección del servidor, el identificador del PC, **su clave pública** y el
   identificador aleatorio de esa ventana.
2. El dispositivo abre el enlace, se autentica en el servidor con su clave y
   manda `request_pairing`. Enseña en grande la huella de **su** clave, calculada
   por él.
3. El servidor avisa al PC con la clave que se autenticó. El PC calcula la
   huella de **la clave que recibió** y la enseña en un aviso.
4. Si coinciden, la persona autoriza. El dispositivo queda en la lista blanca y se
   conecta solo.

### Qué impide cada pieza

| Ataque | Qué lo para |
| --- | --- |
| El servidor cambia la clave del dispositivo por la suya | Las dos huellas no coinciden: el PC enseña la de la clave recibida. |
| El servidor se hace pasar por el PC | La clave del PC viaja en el QR, no por el servidor, y la sesión se ata a ella. |
| Alguien que no tiene el enlace pide emparejarse | Sin el identificador de la ventana se rechaza sin molestar a nadie. |
| Alguien que ve el QR | Solo puede *pedir*. Su huella no es la del dispositivo que se tiene en la mano. |
| Cambiar de petición entre mirar y pulsar | Se aprueba **una huella completa**, no «lo que haya pendiente». Si no es la que espera, la ventana se cierra. |
| Suplantar a un dispositivo ya emparejado | Un identificador conocido con otra clave se rechaza; nunca se sobrescribe. |
| Insistir | Solo cabe una petición a la vez, y tras cinco rechazos el servidor bloquea con espera creciente. |

La clave del PC y el identificador van detrás de la almohadilla del enlace: el
navegador no manda esa parte a ningún servidor.

## El acceso sin desatender

Un dispositivo emparejado sin acceso desatendido **llama**, y en el PC sale un
aviso con «Aceptar» y «Rechazar». Si nadie contesta en un minuto, no entra. Antes
de esto el PC lo rechazaba siempre, así que emparejar sin acceso desatendido no
servía de nada.

## Consecuencias

- La comparación son 64 bits escritos en 16 caracteres. Encontrar otra clave con
  la misma huella exige del orden de 2⁶⁴ intentos dentro de una ventana de cinco
  minutos. Lo que no puede impedir ningún diseño así es que la persona pulse
  «Coincide» sin mirar.
- Quien sirve la página puede cambiarla y hacer que enseñe otra huella. Es el
  límite de cualquier cliente web, y está descrito en
  [cliente-web.md](../deployment/cliente-web.md).
- Se retiran el código, su derivación y la dependencia `argon2`, que solo se usaba
  para eso.
- `GET /v1/info` publica `pairing_requests: true`.
