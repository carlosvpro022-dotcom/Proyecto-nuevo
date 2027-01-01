# 15 · Comparación de alojamientos

Consultado el 01/01/2027. Precios en dólares al mes, sin impuestos. **No se ha contratado nada.** Salen de lo que el buscador
muestra de cada web oficial, que no se pudo abrir desde aquí: hay que confirmarlos al contratar.

## 1. Qué necesita Nexus

Memoria medida en las imágenes de producción, con la base de datos casi vacía y 1.200 peticiones a la web y a la API:

| Web | API | Worker | Redis |
|---|---|---|---|
| 146 MB | 99 MB | 98 MB | 10 MB |

Con 512 MB por proceso hay margen. Falta medirlo con conversaciones y adjuntos reales.

El proyecto de Supabase está en Virginia (Estados Unidos). Conviene alojar Nexus cerca de él.

## 2. Opciones

| | Render | Railway | Servidor propio (DigitalOcean) |
|---|---|---|---|
| Un entorno | **31**: tres procesos a 7 y Redis a 10 | 5 en Hobby o 20 en Pro, con ese uso incluido. Nexus gastaría unos 5 (cálculo propio) | 12 con 2 GB, o 15,60 con copia diaria del servidor |
| Cobro | Fijo | Según uso: puede variar | Fijo |
| Quién mantiene el servidor | Render | Railway | **Alguien tuyo**: actualizaciones, cortafuegos, certificados y averías |
| Redis con `noeviction` | Documentado | Sin comprobar | Lo configuramos |
| Tarea diaria de copia | Sí, pero sin disco propio | Sin comprobar | Sí |

Descartados: Netlify y Vercel, porque el worker tiene que estar siempre encendido. Fly.io costaría parecido (unos 7 por
proceso de 1 GB, más Redis) y pide más manejo técnico.

## 3. Recomendación: Render

Precio fijo, nada que mantener y los tipos de proceso que usa Nexus. Cuesta más que Railway, y se paga por no vigilar el
consumo. Si lo que manda es el precio, Railway. El servidor propio, solo con una persona técnica a cargo.

## 4. Lo demás

| Qué | Pruebas | Producción |
|---|---|---|
| Alojamiento (Render) | 31 | 31 |
| Supabase | 0: el proyecto vacío que ya existe | 25, en una organización aparte |
| Copias (Cloudflare R2) | 0 | 0 hasta 10 GB; después 0,015 por GB |
| Vigilante (UptimeRobot) | 0 | 0: mira cada 5 minutos y admite uso comercial |
| Dominio | 0: sirve la dirección que da Render | Menos de 1 (unos 10 a 11 al año) |
| **Total** | **31** | **unos 57** |

Aparte: WhatsApp, publicidad e inteligencia artificial, que dependen del uso.

- **Supabase:** la organización es gratuita y ya tiene dos proyectos, el máximo. El plan gratuito se pausa tras una semana sin
  actividad y no hace copias: vale para pruebas, no para clientes. La producción va en otra organización para que la
  mejora no afecte al otro proyecto.
- El entorno de pruebas se puede apagar cuando no se use. Render cobra por el tiempo encendido.

## 5. Qué falta programar

- **La copia se guarda en una carpeta, y la tarea diaria de Render no tiene disco.** Hay que enviarla a Cloudflare R2 y poder
  restaurarla desde allí. Sin esto no se pasa a producción.
- El archivo que describe a Render los procesos y sus variables. Si no permite elegir la parte del `Dockerfile`, GitHub
  construye las imágenes y Render las descarga.
