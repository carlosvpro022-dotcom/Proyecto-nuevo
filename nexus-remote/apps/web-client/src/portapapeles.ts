//! Copiar y pegar texto entre este dispositivo y el PC.
//
// Solo cuando la persona lo pide con un boton: en un portapapeles hay contrasenas. El
// texto no se guarda, no se escribe en los pasos de la pagina y viaja por el mismo
// canal cifrado que lo demas.

import type { Conexion } from "./conexion.js";
import { Negado } from "./sesion.js";

/** Lo que admite el PC, en bytes. */
const MAXIMO = 32 * 1024;

/** Algo que no se pudo hacer, contado para la persona. */
export class Fallo extends Error {}

const MOTIVOS: Record<string, string> = {
  permission_denied: "El PC no deja a este dispositivo copiar y pegar.",
  clipboard_empty: "En el PC no hay ningún texto copiado.",
  clipboard_busy: "Otro programa del PC está usando el portapapeles. Pruebe otra vez.",
  too_large: "El texto es demasiado largo: como mucho, unas 30.000 letras.",
  invalid_text: "Ese texto no se puede pegar en el PC.",
};

const traducir = (error: unknown): Fallo =>
  error instanceof Fallo
    ? error
    : new Fallo(
        (error instanceof Negado && MOTIVOS[error.codigo]) ||
          "El PC no pudo hacerlo. Pruebe otra vez.",
      );

/** Lleva al PC lo copiado aqui y lo pega donde este el cursor. */
export async function pegarEnElPc(conexion: Conexion): Promise<void> {
  let texto: string;
  try {
    // Lo primero, sin esperar a nada: Safari solo lo permite dentro de la pulsacion.
    texto = await navigator.clipboard.readText();
  } catch {
    throw new Fallo("Para pegar hay que dar permiso cuando el navegador lo pregunta.");
  }
  if (!texto) {
    throw new Fallo("En este dispositivo no hay ningún texto copiado.");
  }
  // Windows separa las lineas con dos caracteres.
  texto = texto.replace(/\r?\n/g, "\r\n");
  if (new TextEncoder().encode(texto).length > MAXIMO) {
    throw new Fallo(MOTIVOS["too_large"]);
  }
  try {
    await conexion.consultar({ op: "clipboard_set", text: texto });
  } catch (error) {
    throw traducir(error);
  }
  conexion.enviarEntrada({
    kind: "chord",
    modifiers: { shift: false, ctrl: true, alt: false, meta: false },
    keys: ["KeyV"],
  });
}

/**
 * Trae aqui lo que este copiado en el PC.
 *
 * Devuelve nada si ya esta copiado, o el texto si el navegador quiere otra pulsacion
 * para copiarlo: pasa cuando el PC tarda.
 */
export async function copiarDelPc(conexion: Conexion): Promise<string | null> {
  const pedido = conexion
    .consultar({ op: "clipboard_get" })
    .then((respuesta) => String(respuesta["text"]).replace(/\r\n/g, "\n"));
  try {
    // Se le da la promesa y no el texto: Safari exige empezar dentro de la pulsacion.
    const contenido = pedido.then((texto) => new Blob([texto], { type: "text/plain" }));
    contenido.catch(() => {});
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": contenido })]);
    return null;
  } catch {
    try {
      return await pedido;
    } catch (error) {
      throw traducir(error);
    }
  }
}
