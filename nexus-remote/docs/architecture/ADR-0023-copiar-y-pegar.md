# ADR-0023 · Copiar y pegar texto entre el teléfono y el PC

**Estado:** aceptada, autorizada por el propietario · **Fecha:** 2026-12-31

## Contexto

El PC ya sabía leer y escribir su portapapeles, con un permiso para cada cosa, pero la página
no lo pedía. En un portapapeles hay contraseñas, así que importa cuándo viaja lo que hay en él.

## Decisión

1. **Solo al pulsar un botón.** No se sincroniza nada solo, en ninguna de las dos direcciones,
   y el PC tampoco avisa de que se ha copiado algo.
2. **«Pegar en el PC»** deja allí el texto y, cuando el PC confirma que lo tiene, pulsa
   Control+V. Un teclado de teléfono no tiene Control, y sin eso habría que buscar «Pegar».
3. **«Copiar del PC»** trae lo que ya esté copiado allí. No pulsa Control+C: en una terminal,
   eso detiene lo que se esté ejecutando.
4. **La página pide `clipboard_read` y `clipboard_write`.** El PC los sigue cruzando con lo
   concedido a cada dispositivo, y quitarlos vale también para la sesión en curso.
5. **El texto no se escribe** en los pasos de la página, en lo que recuerda el navegador ni en
   el registro del PC, y la página no lo enseña.

Safari solo deja usar el portapapeles dentro de una pulsación. Para copiar se le entrega la
promesa del texto, no el texto; si aun así se niega, sale un botón para copiarlo con otra
pulsación, y a los veinte segundos se olvida.

No cambia el protocolo ni lo que hace el PC. En el host solo se añade que las pruebas puedan
poner un portapapeles en memoria.

## Comprobado

`scripts/verificar-portapapeles.mjs`, con Chromium y un host real con el portapapeles en
memoria: ida y vuelta con acentos, símbolos y varias líneas; que sin pulsar no viaja nada; el
portapapeles vacío; el texto demasiado largo; el navegador que no da permiso; el permiso
retirado a mitad de sesión; y que el texto no aparece en la página ni en el registro del PC con
todo el detalle activado. Leer y escribir el portapapeles de Windows se prueba aparte, en
Windows.

## Consecuencias

- Solo texto, hasta 32 KiB. Lo que no cabe se rechaza, no se recorta.
- El historial del portapapeles de Windows, si está activado, guarda lo pegado como cualquier
  otra copia. Quitarlo de ahí exigiría cambiar el programa del PC.
- **El propietario lo ha probado en Safari y no va bien.** Prefiere usar el ratón de momento,
  así que queda pendiente y sin causa conocida.
