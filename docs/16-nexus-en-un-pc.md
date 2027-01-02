# 16 · Nexus en un PC

Nexus entero en un equipo con Windows y Docker, para el entorno de pruebas. Cuesta 0 al mes, más la luz. Usa los mismos
componentes que Supabase, así que después se puede pasar a la nube con una copia.

## 1. Cuándo sirve

| | PC propio | Alojamiento ([15](15-alojamiento.md)) |
|---|---|---|
| Pruebas con el equipo | **Sí** | Sí |
| Clientes reales | Posible, con riesgo | **Recomendado** |

Si el PC se apaga, se reinicia por una actualización o se va la luz o internet, **nadie puede entrar y nada sale**. Meta
reintenta los mensajes entrantes durante 7 días; después se pierden. Y todo depende de un disco y de quien use ese PC.

## 2. Qué necesita

- Windows 10 u 11 de 64 bits, 8 GB de memoria y 20 GB libres. Nexus ocupa menos de 1 GB de memoria, más lo de Docker.
- **Docker Desktop**, gratis para empresas de menos de 250 personas y 10 millones de dólares al año. Se instala desde
  docker.com y pide permisos de administrador y reiniciar.
- En Docker Desktop → Settings → General: **arrancar al iniciar sesión**. Tras un reinicio, alguien tiene que entrar en Windows.
- El PC enchufado, sin suspensión y con el disco cifrado (BitLocker, en Windows Pro).

## 3. Instalar

1. Descargar el proyecto de GitHub (Code → Download ZIP, en la rama de trabajo) y descomprimirlo.
2. En la carpeta `pc`, abrir una terminal y escribir `.\nexus.cmd instalar`. La primera vez tarda varios minutos.
3. `.\nexus.cmd propietario correo "Nombre"` da el enlace de acceso. Es de un solo uso: no lo compartas.
4. **Abrir `nexus.env` y guardar `COPIAS_CLAVE` en un gestor de contraseñas.** Sin ella las copias no se abren.

Queda en `http://localhost:3000`, **solo desde ese PC**: ni el resto de la red ni internet llegan a él. `.\nexus.cmd` sin nada
más enseña todas las órdenes.

## 4. Copias

- Se hace una al día, cifrada, en `pc\copias`. Si el PC estaba apagado a su hora, se hace al encenderlo.
- **Eso no protege si se rompe o roban el PC.** Para tenerlas fuera, en Cloudflare R2:
  1. Crear un almacén privado, por ejemplo `nexus-copias`.
  2. Crear una credencial de R2 con permiso de leer y escribir **solo en ese almacén**.
  3. En `nexus.env`: `COPIAS_S3_URL=https://CUENTA.r2.cloudflarestorage.com/nexus-copias`, `COPIAS_S3_ID` y
     `COPIAS_S3_SECRETO`. Después `.\nexus.cmd iniciar` y `.\nexus.cmd copia`.
  4. Conviene una regla de bloqueo de 7 días en el almacén: ni quien entre en el PC podría borrar las últimas copias.
- Con el almacén externo puesto, si la copia no llega allí no cuenta como hecha, y el panel avisa.

**En un equipo nuevo:** `.\nexus.cmd preparar`, poner en `nexus.env` la `COPIAS_CLAVE` antigua (y los datos de R2, si se usa) y
`.\nexus.cmd restaurar copia-…`. Después, lo que dice [12 §7](12-puesta-en-produccion.md): la parada de emergencia queda puesta.

## 5. Actualizar

Descargar la versión nueva **encima de la misma carpeta**, para conservar `nexus.env` y `copias`, y `.\nexus.cmd actualizar`.
Hace antes una copia; si falla, no sigue.

## 6. Abrirlo a internet

Hace falta para que entre el resto del equipo y para conectar Meta. **Es publicar: necesita autorización del propietario.**
Se hace con un túnel de Cloudflare, gratuito, que no abre puertos en el router ni enseña la dirección de la casa u oficina:

1. Un dominio en Cloudflare, de unos 10 a 11 dólares al año.
2. Un túnel que lleve `https://TU-DOMINIO` a `http://web:3000`, y su clave en `TUNEL_TOKEN`.
3. En `nexus.env`: `WEB_ORIGIN=https://TU-DOMINIO` y `TRUSTED_PROXIES=2`. Después, `.\nexus.cmd iniciar`.
4. Comprobar en Configuración → «Ver registro» que cada entrada lleva la dirección de quien entra, y no siempre la misma.
5. El vigilante externo, a `https://TU-DOMINIO/api/health/vigilancia`.

## 7. Qué se ha probado

En Linux, con las mismas imágenes: instalar, crear el propietario, matar todo de golpe y volver a arrancar sin perder datos, la
copia diaria, el envío a un almacén que habla el mismo protocolo que Cloudflare R2, y restaurar en una instalación vacía.

**No se ha probado:** en Windows, con Cloudflare R2 real ni el túnel.
