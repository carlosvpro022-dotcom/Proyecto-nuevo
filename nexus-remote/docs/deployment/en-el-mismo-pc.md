# Alojar el servidor en el mismo PC

Esta guía monta NEXUS REMOTE **sin alquilar ningún servidor**: el canal de
señalización corre en el mismo PC con Windows que se va a controlar.

**Coste: 0 €**, o unos 10-15 € al año si quiere un dominio propio en lugar de
uno gratuito.

---

## Lo más fácil: sin tocar el router

Con [Tailscale](https://tailscale.com), una red privada entre sus dispositivos, no hay
que abrir puertos ni importa que el operador comparta la IP. A cambio depende de otra
empresa: qué sabe y qué no está en el
[ADR-0017](../architecture/ADR-0017-red-privada-de-tailscale.md).

1. Instale Tailscale en el PC y en el iPhone, y entre en los dos con **la misma cuenta**.
2. En el PC, `tailscale status --json` dice en `DNSName` el nombre completo, que acaba en
   `.ts.net`.
3. Abra `configurar-servidor.bat` y escriba ese nombre. Si Tailscale enseña un enlace,
   ábralo para permitir *Serve* y los certificados. **No active *Funnel*.**
4. Siga desde el [paso 6](#6-arrancar-y-comprobar). En la aplicación, la *Dirección
   pública* es ese mismo nombre.

### Que atienda sin ventanas abiertas

Cuando ya entre desde el iPhone, `instalar-servicios.bat` lo deja como servicios de Windows:
arranca con el PC y no hay que volver a emparejar. Cierre antes la aplicación y la ventana
negra, y hágalo **delante del PC**: si algo falla puede quedarse sin acceso remoto. Si al
acabar dice **FALTA UN PASO**, el PC no está atendiendo: en el **Panel**, marque *Empezar a
atender al abrir la aplicación* y pulse *Empezar a atender*.
`quitar-servicios.bat` lo deshace. Todavía hace falta que alguien haya iniciado sesión en
Windows para ver la pantalla.

El resto de esta guía es para quien prefiera abrir puertos y no depender de nadie.

---

## Antes de empezar: la comprobación que lo decide todo

Para que el iPhone encuentre su PC desde fuera de casa, su operador tiene que
darle una **IP pública de verdad**. Muchos operadores reparten una IP entre
varios clientes (se llama CGNAT) y entonces **no se puede abrir ningún puerto**
hacia su casa, haga lo que haga en el router.

Compruébelo así, en dos minutos:

1. Entre en la página de administración de su router (suele ser
   `192.168.1.1`) y busque la **IP de internet** o **IP WAN**.
2. Desde el mismo PC, abra <https://api.ipify.org> en el navegador.
3. Compare los dos números.

| Resultado | Qué significa |
| --- | --- |
| **Coinciden** | Tiene IP pública. Siga con esta guía. |
| **No coinciden**, y el router muestra algo que empieza por `100.64`–`100.127` o por `10.` | Es CGNAT. Llame a su operador y pida una IP pública: muchos la dan gratis si se les pide. Si se niegan, esta guía no le sirve y hay que alquilar un servidor. |

---

## Lo que vamos a montar

Tres piezas, todas en su PC:

```
Internet
   │
   ├── TCP 80, 443 ──→  caddy.exe ──→ nexus-signaling.exe
   │                    (cifrado)      (solo escucha en 127.0.0.1)
   │
   └── UDP 51820  ──────────────────→  la sesión cifrada (pantalla, teclado)
```

- **`nexus-signaling.exe`** es el canal de señalización. Escucha **solo en la
  propia máquina**: desde internet no se llega a él directamente.
- **`caddy.exe`** pone el cifrado TLS y consigue el certificado solo. Es lo
  único que mira a internet por TCP.
- El **puerto UDP** es por donde va la sesión: la pantalla, el teclado y los
  archivos, cifrados extremo a extremo.

No hace falta Docker, ni WSL, ni una máquina Linux. Tampoco hace falta
**Coturn**: el relay sirve para cuando los dos extremos no pueden verse, y aquí
su PC es directamente alcanzable. Lo que se pierde está explicado al final.

---

## 1. Un nombre para su casa

Su IP doméstica cambia sola cada cierto tiempo, así que no sirve apuntar a un
número. Hace falta un nombre que se actualice solo.

**Gratis:** regístrese en [DuckDNS](https://www.duckdns.org) o
[No-IP](https://www.noip.com) y cree un nombre, por ejemplo
`micasa.duckdns.org`. Apunte también el
*token* que le da DuckDNS: con él, el propio servidor avisa cada cinco minutos de
su IP y no hay que instalar nada más. (Con No-IP sí hace falta su actualizador.)

**Con dominio propio:** si prefiere algo como `remoto.suapellido.com`, compre
el dominio (unos 10-15 € al año) y use el DNS dinámico de su proveedor.

Compruébelo desde una consola:

```powershell
nslookup micasa.duckdns.org
```

Debe devolver la misma IP que vio en <https://api.ipify.org>.

---

## 2. Fijar la dirección local del PC

Si su PC cambia de dirección dentro de casa, el reenvío de puertos deja de
apuntar a él. En el router, busque **DHCP** → **reserva** o **IP estática** y
fije la dirección de su PC (algo como `192.168.1.50`).

Para saber cuál es ahora:

```powershell
ipconfig | findstr IPv4
```

---

## 3. Abrir los puertos en el router

Busque en su router **Port forwarding**, **Reenvío de puertos** o **Servidores
virtuales**, y añada tres reglas apuntando a la IP que acaba de fijar:

| Puerto externo | Protocolo | Puerto interno | Para qué |
| --- | --- | --- | --- |
| 80 | TCP | 80 | Conseguir y renovar el certificado |
| 443 | TCP | 443 | El canal de señalización, cifrado |
| 51820 | UDP | 51820 | La sesión: pantalla, teclado, archivos |

El 51820 es una elección libre; use el que quiera por encima de 1024, pero
anótelo porque luego hay que ponerlo en el panel.

El cortafuegos de Windows lo abre después `configurar-servidor.bat`, solo para
estos programas.

---

## 4. Los programas

Todo va en un `.zip` que prepara, desde Linux, `scripts/empaquetar-windows.sh`: la
aplicación, el servidor, Caddy (con su suma comprobada) y la página del iPhone.
Descomprímalo en una carpeta fija, por ejemplo `C:\NexusRemote`.

Haga antes la prueba sin puertos de `LEAME.txt` (`iniciar.bat`). Si la captura o el
ratón no funcionan ahí, tampoco lo harán desde fuera.

---

## 5. Configurar

Abra **`configurar-servidor.bat`**. Pregunta el nombre, el puerto UDP y el token de
DuckDNS, y ofrece, preguntando cada cosa:

- abrir el cortafuegos de Windows para estos programas (pide permiso de
  administrador);
- que el PC no se suspenda mientras esté enchufado;
- arrancar el servidor al iniciar sesión en Windows. Es un acceso directo a la
  vista en *Administrador de tareas → Aplicaciones de arranque*.

Genera además el **testigo de alta**, que su PC presenta una sola vez para que nadie
más pueda ocupar su identificador. El testigo y el token de DuckDNS se guardan
cifrados con su cuenta de Windows, en la carpeta `datos`.

Se puede repetir cuando quiera: conserva el testigo y propone lo que ya había.

---

## 6. Arrancar y comprobar

1. Abra **`iniciar-servidor.bat`** y deje la ventana abierta. Vigila el servidor y
   Caddy, y los vuelve a levantar si se caen. Abre también la aplicación.
2. Abra **`comprobar-servidor.bat`**. Revisa por orden el servidor, su IP pública, si
   su operador comparte la IP (CGNAT), el nombre y el certificado.
3. **Desde fuera de casa**, con el móvil en datos y no en el WiFi, abra
   `https://micasa.duckdns.org/health`. Si ve `"status":"ok"`, el reenvío de los
   puertos TCP funciona. El UDP solo se comprueba abriendo una sesión.

---

## 7. La aplicación

Pantalla **Configuración**:

| Campo | Valor |
| --- | --- |
| URL del servidor | `ws://127.0.0.1:8443/v1/signaling` |
| Puerto UDP | `51820` (el que abrió en el router) |
| Dirección pública | `micasa.duckdns.org` |

La URL es la de dentro del PC a propósito: muchos routers no dejan que un equipo se
llame a sí mismo por su dirección pública. El QR lleva la pública, con TLS, porque la
saca del tercer campo.

En el **Panel**, pegue el testigo, pulse **Empezar a atender** y marque **Empezar a
atender al abrir la aplicación**. Siga con el [paso 6 de la lista de
pruebas](probar-en-windows.md#6-emparejar-el-iphone-y-conectarse) para emparejar el
iPhone.

### Si el PC se reinicia

Con el arranque automático y esa casilla, vuelve a estar localizable solo, sin
testigo y sin emparejar otra vez. **Pero alguien tiene que iniciar sesión en
Windows**: la captura necesita un escritorio, y antes de la contraseña no lo hay. Y un
dispositivo sin *acceso desatendido* sigue necesitando que alguien acepte la sesión en
el PC.

---

## Lo que este montaje no da

Conviene saberlo antes de depender de él.

**No hay relay.** Si la red desde la que se conecta el iPhone bloquea el tráfico
UDP saliente —ocurre en algunas redes de empresa y de hoteles—, la sesión no se
establecerá. Desde una red móvil normal o un WiFi doméstico funciona. Si llega a
molestarle, la solución es alquilar un servidor pequeño y poner ahí Coturn; la
guía está en [`despliegue.md`](despliegue.md).

**El servidor solo está encendido cuando el PC lo está.** Lo cual no importa:
si el PC está apagado, no hay nada que controlar.

**Hay un puerto de su casa abierto a internet.** Lo que queda expuesto es Caddy
y, detrás, el canal de señalización, que:

- solo escucha en `127.0.0.1`, de modo que únicamente Caddy llega a él;
- rechaza cualquier conexión que no demuestre tener una clave registrada;
- corta los mensajes grandes antes de almacenarlos;
- limita los intentos por dispositivo y por dirección de origen;
- no expone ninguna ruta de administración.

Aun así, un puerto abierto es un puerto abierto. Mantenga el PC actualizado y el
testigo de alta donde guarda sus contraseñas.

**En el WiFi de casa puede no abrirse la página.** El teléfono la pide por la dirección
pública, y hay routers que no saben devolver esa conexión hacia dentro (*NAT
loopback* o *hairpin*). Si le pasa, use los datos móviles. La pantalla sí va por el
camino corto: el PC anuncia también su dirección de casa.

**Si su IP cambia**, el DNS dinámico lo arregla solo, pero una sesión que
estuviera abierta en ese momento se cae y hay que volver a conectar.

---

## Si algo no funciona

| Síntoma | Dónde mirar |
| --- | --- |
| No sabe qué falla | `comprobar-servidor.bat`. Los registros están en `datos\servidor.log` y `datos\caddy.err.log`. |
| Funciona en casa pero no desde fuera | Reenvío de puertos, o CGNAT (apartado inicial). |
| Error de certificado | Los puertos 80 y 443 tienen que llegar hasta Caddy. Mire `datos\caddy.err.log`. |
| *Probar conexión* dice que rechazó la identidad | Falta el testigo de alta. `configurar-servidor.bat` lo vuelve a enseñar. |
| Conecta pero la sesión no llega a abrirse | El puerto UDP del router y el del panel tienen que ser el mismo. |

---

## Qué está probado y qué no

- `scripts/verificar-servidor-en-casa.mjs` ejecuta estos mismos programas: entrar por
  el nombre público con el PC conectado por dentro, recuperarse de una caída y volver
  a entrar tras un reinicio sin testigo.
- `scripts/verificar-dos-redes.sh` repite lo anterior con el teléfono **en otra red**:
  un router en casa que solo deja pasar esos tres puertos y otro, del lado del móvil,
  que cambia los puertos al azar. Son redes de Linux, no un router ni un operador
  reales, pero ningún extremo alcanza la dirección privada del otro.

**Sin probar todavía:** su router, DuckDNS, el certificado de Let's Encrypt y el
iPhone.
