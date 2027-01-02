# 12 · Puesta en producción

**Nada de esto se ha hecho todavía.** Publicar necesita la autorización expresa del propietario.

## 1. Qué hace falta contratar o decidir

| Qué | Requisito |
|---|---|
| Alojamiento | Que mantenga encendidos **tres procesos** (web, API y worker) a partir de imágenes de Docker, con secretos separados por proceso. Un alojamiento solo de páginas o de funciones sueltas no sirve: el worker no puede dormirse |
| Redis | Con `maxmemory-policy noeviction`. No necesita copia: los trabajos se reconstruyen |
| Base de datos, identidad y archivos | El proyecto de Supabase ya creado, hoy vacío |
| Dominio | Con HTTPS. Meta exige una dirección pública |
| Vigilante externo | Un servicio que visite una dirección cada pocos minutos y avise al móvil o al correo |
| Sitio para las copias | Fuera de Supabase y del alojamiento, para no perderlo todo a la vez |

Precios y recomendación: [15 · Alojamiento](15-alojamiento.md).

## 2. Imágenes

```bash
docker build --target servidor -t nexus-servidor .   # API y worker
docker build --target web      -t nexus-web .
docker build --target copias   -t nexus-copias .     # copia diaria y restauración
```

| Proceso | Imagen y orden | ¿Público? |
|---|---|---|
| Web | `nexus-web`, puerto 3000 | Sí, por HTTPS |
| API | `nexus-servidor`, puerto `PORT` (4000) | No: se llega a ella por la web, en `/api` |
| Worker | `nexus-servidor` con `node apps/server/dist/main.worker.js` | No |
| Copia diaria | `nexus-copias`, una vez al día | No |

**Un solo worker.** Los mensajes de cada conversación se procesan en orden, y con dos podrían cruzarse.

## 3. Variables de cada proceso

Cada uno recibe solo las suyas. La API no arranca si encuentra una credencial de envío.

| Variable | Web | API | Worker | Copia |
|---|---|---|---|---|
| `API_URL` (dirección interna de la API) | Sí | | | |
| `DATABASE_URL` (usuario `nexus_app`) | | Sí | Sí | |
| `REDIS_URL`, `AUTH_URL`, `WEB_ORIGIN` | | Sí | Sí | |
| `AUTH_SECRET_KEY`, `STORAGE_URL` | | Sí | Sí | Sí |
| `TRUSTED_PROXIES`: saltos delante de la API; la web cuenta como uno | | Sí | | |
| `META_APP_SECRET` | | Sí | Sí | |
| `META_VERIFY_TOKEN` | | Sí | | |
| `META_APP_ID` | | | Sí | |
| Credenciales de WhatsApp, página, anuncios y Anthropic ([README](../README.md)) | | | Sí | |
| `ENTORNO` = `produccion` | | | Sí | |
| `MIGRATION_DATABASE_URL` (usuario administrador) | | | | Sí |
| `COPIAS_DIR`, `COPIAS_CLAVE`, `COPIAS_A_CONSERVAR` (14 días) | | | | Sí |
| `COPIAS_S3_URL`, `COPIAS_S3_ID`, `COPIAS_S3_SECRETO`: almacén externo ([16 §4](16-nexus-en-un-pc.md)) | | | | Sí |

- En `DATABASE_URL` y `MIGRATION_DATABASE_URL` se usa la conexión directa o la de sesión de Supabase, no la de
  transacción, con `sslmode`.
- **Entorno de pruebas:** otro proyecto de Supabase, otro Redis y `ENTORNO=pruebas`. Aunque tenga credenciales reales, solo
  escribe a los números e identificadores de `DESTINOS_DE_PRUEBA`, separados por comas. No publica ni gasta.
- `COPIAS_CLAVE` se crea con `openssl rand -hex 32` y se guarda **también fuera** del servidor, en el gestor de contraseñas
  del propietario. **Sin ella las copias no sirven.**

## 4. Supabase

1. Authentication: **registro de usuarios desactivado**, caducidad del testigo 900 segundos, contraseña de 12 caracteres
   como mínimo, doble factor TOTP activado y claves de firma asimétricas.
2. Data API: el esquema `nexus` **no** se expone. Lo más seguro es desactivarla: Nexus no la usa.
3. Storage: nada que crear. El almacén privado nace con el primer archivo.
4. `npm run migrar` con `MIGRATION_DATABASE_URL` y `APP_DB_PASSWORD`. Después, mirar los avisos de seguridad de Supabase.

## 5. Arranque, en orden

1. Base de datos y Redis. Migraciones.
2. API, worker y web. Abrir `https://TU-DOMINIO/entrar`.
3. `npm run crear-propietario` y activar el doble factor.
4. Programar la copia diaria y lanzarla una vez. En el panel desaparece su aviso.
5. Apuntar el vigilante externo a `https://TU-DOMINIO/api/health/vigilancia`. Contesta 200 si todo va bien y 503 si no
   llega a la base de datos o a Redis, el worker se paró, hay trabajo atascado o caduca una credencial.
   **Comprobarlo parando el worker:** a los dos minutos tiene que llegar el aviso.
6. Negocio, personas, tarjetas de conocimiento y topes.
7. Conectar Meta como dice el README, **empezando por un número y una página de prueba**. Mandar un mensaje desde un
   teléfono del equipo y comprobar que llega: si `META_APP_SECRET` no es el correcto, los avisos se rechazan.
8. Con todo bien, el número real. Antes hay que resolver su uso actual en WhatsApp Business.

## 6. Actualizar

Copia, migraciones, y después API, worker y web. Las migraciones solo avanzan: para volver atrás se restaura la copia.

## 7. Copias y restauración

- La copia guarda los datos, las cuentas con su contraseña y su doble factor, y los adjuntos. Va cifrada.
  Lo que no está: las sesiones abiertas y las credenciales del alojamiento.
- Las copias propias de Supabase no incluyen los adjuntos. Son un complemento, no un sustituto.
- `npm run ensayo:copias` repite el ensayo entero en este repositorio.

Para restaurar, en un proyecto de Supabase **vacío**:

1. Las variables de la copia apuntando al proyecto nuevo, y `APP_DB_PASSWORD`.
2. `npm run restaurar -- /ruta/copia-AAAAMMDDTHHMMSSZ`, o solo el nombre si está en el almacén externo. Comprueba la copia entera antes de escribir nada.
3. Cambiar las variables de la API y del worker, y arrancar.
4. **La parada de emergencia queda puesta** y todo lo que esperaba o estaba aprobado queda cancelado: pudo salir después de
   la copia. Hay que mirar en WhatsApp, Facebook y el administrador de anuncios qué salió.
5. Repetir lo que se hiciera después de la copia: **borrados de datos personales**, bajas de promociones y personas desactivadas.
6. Levantar la parada.

Si alguien no puede entrar con su doble factor en el proyecto nuevo, el propietario le da un enlace; para sí mismo, con
`npm run crear-propietario`.

## 8. Qué hacer con cada aviso

| Aviso | Qué hacer |
|---|---|
| El proceso que envía y recibe está parado | Mirar su registro en el alojamiento y arrancarlo. No se pierde nada |
| Trabajo atascado | Con el worker en marcha, suele ser Redis o Meta. Mirar el registro |
| Trabajos que no se pudieron terminar | Arreglar la causa y pulsar «Reintentar» en el panel |
| La credencial caduca pronto o no sirve | Crear otra en Meta, cambiarla en el worker y reiniciarlo |
| Falló la última lectura | Esperar diez minutos. Si sigue, revisar los permisos en Meta |
| La copia va con retraso | Mirar el registro de la tarea diaria |
| Revisar la versión de Meta | Leer los cambios, subir `GRAPH_VERSION`, pasar las pruebas y cambiar la fecha |

## 9. Semana supervisada (criterio 8.6)

Cada día: comparar los chats del teléfono con los de Nexus, mirar en Aprobaciones lo que salió y quién lo aprobó, y anotar
cualquier diferencia. La IA y los anuncios, apagados hasta que los mensajes lleven varios días sin fallos.
