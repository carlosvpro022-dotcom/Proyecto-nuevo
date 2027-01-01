# 10 · Informe de la fase 7

Fecha: 01/01/2027. Alcance: marketing y publicidad, **con Meta y Anthropic simulados**. No se ha
creado ninguna campaña, no se ha gastado nada y no se ha escrito a nadie.

**La fase no está cerrada**: 7.7 necesita una cuenta publicitaria real, y los demás criterios se han
demostrado contra una Meta simulada.

## 1. Qué hay

En Marketing y publicidad, para propietario y marketing:

- **Resumen**: cuenta publicitaria, topes de gasto, campañas ajenas a Nexus y recomendaciones.
- **Estrategia**: escrita a mano o propuesta por la IA a partir de datos propios, del conocimiento y,
  si se pide, de la web. Cada cambio guarda la versión anterior.
- **Públicos**: departamentos, ciudades con radio, edad, sexo e intereses, con el alcance que da Meta.
- **Anuncios**: imagen del equipo y texto propio o de la IA.
- **Campañas**: borrador, creada en pausa y activa, con una aprobación en cada paso.
- **Resultados**: gasto, clics, personas que escribieron y ventas, por anuncio y por fechas.
- **Envíos**: una plantilla de WhatsApp a varias personas con una sola aprobación.
- **Página**: lo de la fase 4, que ahora es una pestaña.

| | Propietario | Marketing | Asesor |
|---|---|---|---|
| Preparar estrategia, públicos, anuncios y campañas | Sí | Sí | No |
| Fijar los topes | Sí | No | No |
| Aprobar crear, activar, cambiar presupuesto o pausar | Sí | No | No |
| Aprobar un envío a varias personas | Sí | Sí | No |

## 2. Criterios y su prueba

| Criterio | Estado | Prueba |
|---|---|---|
| 7.1 Recorrido completo | Hecho, simulado | De la investigación a una venta atribuida, en el servidor y en un navegador |
| 7.2 Nace en pausa, dos aprobaciones | Hecho, simulado | Lo creado en Meta está en pausa hasta la segunda aprobación. Si se pierde la respuesta, se busca en Meta y no se crea dos veces |
| 7.3 Los topes mandan | Hecho, simulado | Sin topes no se propone. Por campaña, mes y día; con dos aprobaciones a la vez; con el tope rebajado después de aprobar; y saltándose la aplicación, contra la base de datos |
| 7.4 Lo que enseña la aprobación | Hecho, simulado | Gasto máximo, fechas, público, ubicaciones y anuncio, comparados con lo que llega a Meta |
| 7.5 Solo Facebook | Hecho, simulado | Se rechaza en la pantalla, en la propuesta y en la base de datos. Cada anuncio lleva escrito que solo va a Facebook |
| 7.6 Cambios hechos en Meta | Hecho, simulado | Presupuesto, estado, ubicaciones, campaña borrada y campaña ajena. Mientras hay diferencia no se activa |
| 7.7 El gasto coincide | **Pendiente** | Coincide con la cuenta simulada, en sus días y su zona horaria. Falta compararlo con el administrador de anuncios real |
| 7.8 De la venta al anuncio | Hecho, simulado | Por WhatsApp y Messenger, también al unir fichas. Lo que no tiene origen sale sin atribuir |
| 7.9 Recomendaciones | Hecho, simulado | Siempre con datos, motivo y efecto. Las de la IA con una cifra que no está en los resultados se descartan. Ninguna se aplica sola |
| 7.10 Envío a varios | Hecho, simulado | Excluye bajas, bloqueos y a quien no dio permiso, también si se da de baja entre la aprobación y el envío. Se pausa, se detiene con la parada y se reanuda sin repetir |

## 3. Decisiones

- **El tope cuenta lo que se puede gastar, no lo gastado.** Una campaña activa ocupa todo su
  presupuesto desde que se aprueba. Si cruza dos meses, lo que le queda cuenta entero en ambos.
- **Cada campaña tiene un presupuesto total y una fecha de fin.** No hay campañas sin límite.
- **La categoría de productos financieros viene marcada.** Con ella no se puede elegir edad, sexo ni
  intereses. Nexus exige además un radio de al menos 25 km.
- Lo que alguien cambie en Meta no se deshace: se avisa, y el propietario lo corrige allí o lo da por
  bueno. Un cambio de ubicaciones o de público no se puede dar por bueno.
- **Pausar también se aprueba.** Nexus avisa, pero nunca pausa por su cuenta.
- **La parada de emergencia no pausa lo que ya está activo en Meta**, y mientras dura tampoco se puede
  pausar desde aquí: hay que hacerlo en el administrador de anuncios. La pantalla lo dice.
- **No se sube a Meta ninguna lista de clientes ni ninguna venta.**
- Una venta se atribuye al último anuncio desde el que escribió esa persona en los 90 días anteriores.
- **Buscar en la web va en una petición aparte**, solo con el objetivo que escribió la persona y el
  país. Un hallazgo sin fuente, o con una cifra que su fuente no dice, se descarta.
- Un envío a varios usa solo plantillas de promoción: así el permiso se vuelve a mirar mensaje a
  mensaje. Un resultado en duda no se repite.
- El precio por mensaje lo escribe quien prepara el envío: no se ha encontrado una tarifa fiable para
  Colombia. El coste que se aprueba depende de ese dato.
- «Actualizar ahora» ya no descarta la petición si acaba de leerse Meta: espera unos segundos.

## 4. Qué NO se ha probado

- **Nada contra Meta real**: ni crear, ni leer, ni los permisos. Falta confirmar allí que admite esta
  combinación de objetivo (interacción) y destino (WhatsApp), con la categoría financiera.
- **El nombre con el que Meta cuenta las conversaciones iniciadas.** Si fuera otro, la columna
  «Conversaciones según Meta» saldría a cero. «Escribieron» no depende de él.
- Cómo se ve la vista previa de Meta dentro de la aprobación. Se probó con una página simulada.
- **Nada contra Anthropic real**: ni la calidad de lo que investiga o escribe, ni su coste.
- Un envío grande: se ha probado con seis personas.
- **La parte legal**: publicidad de crédito, Ley 2300 de 2023 (horarios y canales) y Ley 1581 de 2012
  (datos personales). Debe revisarla un abogado.

## 5. Límites conocidos

- **El tope diario es una media.** Meta reparte el presupuesto y un día puede gastar más. Los topes por
  campaña y por mes son los firmes.
- **Nexus no controla lo que se haga directamente en Meta.** Una campaña creada allí se mide, pero no
  se frena. Conviene fijar también un límite de gasto en la propia cuenta publicitaria.
- Meta se lee cada diez minutos: un cambio hecho allí puede tardar eso en verse. Antes de activar o
  cambiar un presupuesto se vuelve a leer.
- Meta corrige las cifras durante 28 días. Nexus vuelve a leer ese periodo.
- Solo se atribuye lo que llega con el identificador del anuncio. Quien ve el anuncio y llama o va al
  local sale sin atribuir.
- La comprobación confirma que **la cifra consta, no que la frase sea cierta**.
- El coste de una búsqueda web no se conoce antes: se reserva una cantidad holgada, que podría
  superarse un poco.
- El horario de los envíos no conoce los festivos.
- Solo imágenes: no hay vídeo, ni anuncios de carrusel, ni audiencias a partir de clientes.

## 6. Cómo se cierra

1. Negocio verificado en Meta, cuenta publicitaria en pesos con método de pago, y su credencial en el
   servidor ([README](../README.md)).
2. El propietario fija los topes y confirma con un abogado la categoría financiera.
3. Una campaña pequeña: crearla, mirarla en Meta, activarla, cambiarla allí y ver el aviso.
4. Comparar el gasto de unos días con el administrador de anuncios. Si coincide, se marca 7.7.
5. Un envío a pocas personas del equipo.
