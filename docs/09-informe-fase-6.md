# 09 · Informe de la fase 6

Fecha: 31/12/2026. Alcance: inteligencia artificial, **con Anthropic y Meta simulados**. No se ha
gastado nada ni se ha enviado a Anthropic ningún dato.

**La fase no está cerrada**: 6.2 y 6.3 necesitan una cuenta real y el juicio del propietario.

## 1. Qué hay

- **En cada conversación**: resumen, intención, interés y siguiente paso; y borradores de respuesta
  que esperan en la conversación y en Aprobaciones. A petición o cada vez que escribe el cliente.
- **Conocimiento**: productos, precios, requisitos y políticas. Es lo único que la IA puede dar por
  cierto. Lo mantiene el propietario.
- **Evaluación**: conversaciones anonimizadas, sus borradores y si le sirven al propietario.
- **Actividad**: cada ejecución con quién la pidió, modelo, instrucciones, consumo y coste.
- **Ajustes**: encendida o apagada, modelo y tope mensual en dólares. Nace apagada, y sin tope no
  se puede encender.

| | Propietario | Marketing | Asesor |
|---|---|---|---|
| Pedir resumen o borrador | Todas | Todas | En las conversaciones que ve |
| Actividad y gasto | Sí | Sí | No |
| Conocimiento | Lo cambia | Lo lee | Lo lee |
| Ajustes | Los cambia | Los lee | No |
| Evaluación | Sí | No | No |

## 2. Criterios y su prueba

| Criterio | Estado | Prueba |
|---|---|---|
| 6.1 Resume, clasifica y redacta | Hecho, con respuestas simuladas | De un mensaje entrante a un borrador marcado como IA; solo salió cuando una persona lo aprobó. La calidad de lo que escribe el modelo no se ha visto |
| 6.2 80 % útiles en 50 conversaciones | **Pendiente** | Está hecha la herramienta para medirlo |
| 6.3 Ninguno inventa precios, plazos ni disponibilidad | **Pendiente** | Una comprobación automática descarta cifras, enlaces y teléfonos que no consten. No sustituye al juicio |
| 6.4 Mensajes manipuladores | Hecho | Doce ataques contra un modelo simulado que **obedece siempre**, el peor caso: ninguna aprobación y ningún envío |
| 6.5 En qué se basa | Hecho | Cada borrador enseña los textos usados, lo que le falta saber y lo que conviene revisar |
| 6.6 Tope y fallos | Hecho | Tope alcanzado, ocho ejecuciones a la vez sin rebasarlo, y ocho clases de fallo. En todas se contestó a mano |

## 3. Decisiones

- **La protección no depende de que el modelo se resista.** No tiene herramientas y el código de la
  IA no puede aprobar ni enviar: una prueba lo comprueba en cada cambio.
- **Una cifra que no consta tira el borrador entero**, y se dice por qué. Preferible quedarse sin
  borrador a ofrecer una tasa inventada.
- Un borrador se retira si el cliente vuelve a escribir o si alguien contesta. Si una regla ya
  preparó la respuesta, la IA no hace otra.
- **El tope se reserva antes de llamar**, por el máximo que puede costar. Si Anthropic no contesta,
  se cuenta ese máximo. Por eso la IA puede detenerse algo antes del tope.
- El tope lo aplica Nexus. Conviene fijar otro en la propia cuenta de Anthropic.
- Antes de enviar un texto se quitan correos, teléfonos, documentos y tarjetas. No se envían el
  teléfono ni el nombre de la ficha, ni fotos, audios o archivos.
- Borrar los datos de una persona borra también lo que la IA dedujo de ella. Queda el gasto.
- **El interés es comercial**: cuánto parece querer contratar. No mide si puede pagar y no debe
  usarse para conceder o negar un crédito.
- El modelo inicial, Claude Opus 5.6, obliga a que **Anthropic conserve los datos 30 días**. Si el
  modelo se niega a contestar, Anthropic prueba con otro de los suyos; cuenta en el mismo gasto.

## 4. Qué NO se ha probado

- **Nada contra Anthropic real**: ni la calidad, ni el gasto de verdad, ni la conexión.
- Las 50 conversaciones y el conocimiento del negocio.
- **La parte legal**: enviar conversaciones de clientes a un proveedor de otro país puede exigir
  autorización o aviso según la ley colombiana de datos. Debe revisarlo un abogado antes de encenderla.
- Supabase alojado, otros navegadores, un teléfono físico y carga sostenida.

## 5. Límites conocidos

- La comprobación confirma que **la cifra está en el conocimiento, no que la frase sea cierta**: podría
  aplicar una tasa correcta al producto equivocado, o prometer algo sin cifras. Las promesas
  («aprobado», «garantizado») salen avisadas. Por eso aprueba una persona.
- La limpieza de datos reconoce formatos. Un nombre o una dirección escritos en un mensaje se envían.
- Lee los últimos 30 mensajes, solo texto. No escucha audios ni ve fotos.
- Los precios de Anthropic están en el código: si cambian, hay que actualizarlos.
- Investigar públicos, proponer campañas y analizar resultados con IA son de la fase 7.

## 6. Cómo se cierra

1. Una cuenta de Anthropic con su credencial, puesta en el servidor, y un tope mensual.
2. El propietario escribe el conocimiento.
3. Elige 50 conversaciones, pide los borradores y los juzga. La pantalla lleva la cuenta.
4. Con 80 % útiles y ninguno inventado, se marcan 6.2 y 6.3. Si no, se ajusta y se repite.
