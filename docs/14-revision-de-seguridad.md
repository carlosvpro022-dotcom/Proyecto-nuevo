# 14 · Revisión de seguridad

Fecha: 01/01/2027. **Ningún hallazgo crítico ni alto queda abierto.**

La hizo quien escribió el código, leyéndolo y con pruebas. No es una auditoría independiente ni una prueba de intrusión, y
no había nada publicado que atacar.

## 1. Qué se miró

Acceso y sesión; permisos de cada ruta por rol; aprobación y su candado en la base de datos; permisos del usuario de la
aplicación; avisos entrantes y su firma; archivos; consultas a la base de datos; cabeceras y política de contenido;
peticiones desde otras webs; límites de intentos; credenciales y qué proceso las tiene; IA e instrucciones escondidas en
mensajes; dependencias; e historial del repositorio en busca de secretos (ninguno).

## 2. Hallazgos corregidos

| Gravedad | Hallazgo | Corrección y prueba |
|---|---|---|
| **Alta** | Quien recuperaba el acceso y repetía su contraseña anterior no cerraba las sesiones abiertas. Una sesión robada volvía a servir, y se renovaba | Usar el enlace cierra las demás sesiones y deja sin valor todo lo emitido antes. `session.test.ts` lo reproduce |
| Crítica, solo en desarrollo | Aviso publicado sobre `vite`, que usan las pruebas. No forma parte de lo que se publica | Actualizado. `npm audit` no encuentra nada |
| Media | Un entorno de pruebas con credenciales reales podía escribir a clientes | Fuera de `ENTORNO=produccion` solo se escribe a los destinos de prueba, no se publica ni se gasta. En un servidor no arranca sin decir cuál es |
| Media | Un trabajo abandonado tras muchos intentos no avisaba ni se podía repetir | Aviso urgente y «Reintentar» |
| Baja | Un corte entre dos pasos podía dejar bloqueada para siempre una cuenta por intentos fallidos | Los dos pasos van juntos |
| Baja | Un adjunto sin tamaño declarado se descargaba sin límite | Se corta al llegar al máximo |
| Baja | Una restauración podía volver a mandar lo ya enviado | Se cancela lo pendiente y queda puesta la parada |

## 3. Hallazgos abiertos

| Gravedad | Hallazgo | Por qué se deja |
|---|---|---|
| Media | **El repositorio de GitHub es público** (visto el 02/01/2027): cualquiera lee el código y estos documentos. No contiene claves, teléfonos ni datos de clientes | Lo decide el propietario. Recomendado: hacerlo privado |
| Media | La API de identidad de Supabase es pública y no pasa por nuestro límite de intentos | Tiene los suyos. Hay que configurarla como dice [12 §4](12-puesta-en-produccion.md). Sin comprobar, porque el proyecto está vacío |
| Baja | Quien conozca un correo puede bloquearle la entrada 15 minutos fallando a propósito | Es el precio de frenar a quien prueba contraseñas. No afecta a quien ya está dentro |
| Baja | Tras «Salir», una copia del testigo valdría hasta 15 minutos | Dura poco y no se puede renovar. Desactivar a la persona sí es inmediato |
| Baja | Los archivos subidos que nadie llega a usar no se borran | Solo los sube el equipo y nadie más los ve |
| Baja | La dirección de vigilancia dice a cualquiera si algo falla, sin decir qué | El vigilante externo no tiene cuenta |

## 4. Fuera del código

- **Plazos de conservación** de los datos personales: faltan. Los tiene que fijar un abogado (Ley 1581 de 2012).
- Doble factor en las cuentas de Supabase, Meta, Anthropic, GitHub, el dominio y el alojamiento: quien entre en una de
  ellas se salta todo lo anterior.
- Una prueba de intrusión independiente, recomendable antes de tratar muchos datos.

## 5. Cómo se mantiene

CI pasa en cada cambio las pruebas de permisos de cada ruta y de la frontera de salida, el ensayo de la copia y
`npm audit` sobre lo que se publica.
