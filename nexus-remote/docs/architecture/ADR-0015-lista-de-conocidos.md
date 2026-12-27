# ADR-0015 · El servidor sabe a quién conoce cada PC

**Estado:** aceptada · **Fecha:** 2026-12-27 · **Revisa:** [ADR-0011](ADR-0011-directorio-de-identidades.md)

## Contexto

Con el servidor abierto a Internet, cualquiera puede darse de alta como
controlador: solo necesita una clave recién generada. No entraba, porque el PC
lo rechazaba, pero la petición **llegaba al PC**. Mientras el PC la contestaba
constaba como ocupado, y quien insistiera podía estorbar al dueño.

Había además dos huecos en el directorio de identidades:

- Los controladores se quedaban en memoria para siempre, hasta 4.096. Un
  desconocido podía llenarlo y dejar sin sitio al iPhone del dueño.
- Al reiniciar el servidor, quien se presentara primero con el identificador del
  iPhone se lo quedaba, y el iPhone de verdad no podía entrar.

## Decisión

El PC le dice al servidor **a quién conoce**: identificador y huella de la clave
de cada dispositivo de su registro, y el emparejamiento abierto si lo hay
(`GuestList`, dentro de `RegisterHost`). Lo repite entero cada vez que cambia.

Con eso, el servidor:

| Quién | Qué pide | Qué hace el servidor |
|---|---|---|
| Conocido, con su clave | sesión | se la pasa al PC |
| Desconocido | sesión | la rechaza él; el PC no recibe nada |
| Desconocido con el enlace abierto | emparejarse | se la pasa al PC |
| Desconocido sin ese enlace | emparejarse | la rechaza y cuenta para el límite de intentos |
| Cualquiera con el identificador de un conocido y otra clave | conectarse | lo rechaza, o lo echa si ya estaba |

Y los desconocidos dejan de acumularse: se les olvida al desconectarse y no
pueden ser más de 16 a la vez. Los topes generales bajan a 64 dispositivos y 16
sesiones, que para un propietario sobran.

### No es un permiso

La lista **solo puede quitar**, nunca conceder. El PC vuelve a comprobarlo todo
contra su registro, como antes. Un servidor comprometido que la ignore vuelve a
la situación anterior: molesta, pero no entra.

### Los revocados van en la lista

A propósito. Siguen sin poder entrar, pero si alguien lo intenta con un teléfono
robado el dueño tiene que verlo en el historial, y para eso el intento tiene que
llegar al PC.

### Compatibilidad

El campo es opcional.

| PC | Servidor | Resultado |
|---|---|---|
| nuevo | nuevo | filtra el servidor |
| nuevo | anterior | el servidor ignora el campo; decide el PC, como antes |
| anterior | nuevo | sin lista no se filtra; decide el PC, y queda anotado |

El cliente web no cambia, y los emparejamientos existentes siguen valiendo.

## Consecuencias

A favor:

- Un desconocido no puede ocupar el PC ni hacerle trabajar.
- El identificador de un teléfono emparejado es suyo aunque se reinicie el
  servidor, en cuanto el PC se conecta.

En contra:

- El servidor pasa a saber qué dispositivos están emparejados con qué PC. Antes
  solo lo veía cuando se conectaban. No aprende permisos ni nombres.
- Los intentos de desconocidos ya no salen en el historial del PC. Quedan en el
  registro del servidor, con la línea «sin pasar: no lo conoce».
- Sigue siendo posible gastar los 16 sitios de desconocidos e impedir emparejar
  un dispositivo **nuevo** mientras dure. Los ya emparejados no lo notan.
