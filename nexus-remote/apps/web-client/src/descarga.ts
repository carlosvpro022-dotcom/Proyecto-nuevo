//! Un archivo que llega del PC, trozo a trozo.
//
// El formato lo define el PC: una cabecera fija de 22 bytes con la version, el tipo, la
// transferencia (16 bytes) y el numero de trozo, y despues los datos. El ultimo marco
// lleva el SHA-256 del archivo entero. Hasta que no cuadra no hay archivo: uno a medias
// con aspecto de estar completo es peor que un error.

import { bytesAHex } from "./bytes.js";

/** Lo mas grande que se descarga. El archivo entero tiene que caber en la memoria. */
export const TOPE_DE_DESCARGA = 200 * 1024 * 1024;

const VERSION = 1;
const CABECERA = 22;
const DATOS = 1;
const FIN = 2;

export class Descarga {
  /** El archivo, ya comprobado. */
  readonly hecha: Promise<Uint8Array<ArrayBuffer>>;
  /** Como la llama el PC, cuando la acepta. */
  id: string | null = null;
  private bien!: (datos: Uint8Array<ArrayBuffer>) => void;
  private mal!: (error: Error) => void;
  private readonly progreso: (parte: number) => void;
  private datos = new Uint8Array(0);
  private recibidos = 0;
  private trozos = 0;
  private acabada = false;
  /** Lo que llego antes que la respuesta que dice que transferencia es. */
  private adelantados: ArrayBuffer[] = [];

  constructor(progreso: (parte: number) => void) {
    this.progreso = progreso;
    this.hecha = new Promise((bien, mal) => {
      this.bien = bien;
      this.mal = mal;
    });
    this.hecha.catch(() => {});
  }

  /** El PC la acepto, con este nombre y este tamano. */
  empezar(id: string, bytes: number): void {
    if (bytes > TOPE_DE_DESCARGA) {
      this.fallar(new Error("es demasiado grande"));
      return;
    }
    this.id = id;
    this.datos = new Uint8Array(bytes);
    for (const marco of this.adelantados.splice(0)) {
      this.recibir(marco);
    }
  }

  recibir(marco: ArrayBuffer): void {
    if (this.acabada) {
      return;
    }
    if (this.id === null) {
      this.adelantados.push(marco);
      return;
    }
    const bytes = new Uint8Array(marco);
    // Puede quedar en camino algo de otra que se cancelo.
    if (bytes.length < CABECERA || bytesAHex(bytes.subarray(2, 18)) !== this.id.replace(/-/g, "")) {
      return;
    }
    const numero = new DataView(marco).getUint32(18);
    const carga = bytes.subarray(CABECERA);
    if (bytes[0] !== VERSION) {
      this.fallar(new Error("el PC usa otra version"));
    } else if (bytes[1] === DATOS) {
      if (numero !== this.trozos || this.recibidos + carga.length > this.datos.length) {
        this.fallar(new Error("llego desordenado"));
        return;
      }
      this.datos.set(carga, this.recibidos);
      this.recibidos += carga.length;
      this.trozos += 1;
      this.progreso(this.recibidos / this.datos.length);
    } else if (bytes[1] === FIN) {
      void this.comprobar(numero, bytesAHex(carga));
    } else {
      this.fallar(new Error("el PC la corto"));
    }
  }

  private async comprobar(trozos: number, resumen: string): Promise<void> {
    const suyo = bytesAHex(new Uint8Array(await crypto.subtle.digest("SHA-256", this.datos)));
    if (trozos !== this.trozos || this.recibidos !== this.datos.length || suyo !== resumen) {
      this.fallar(new Error("no llego completo"));
      return;
    }
    if (!this.acabada) {
      this.acabada = true;
      this.bien(this.datos);
    }
  }

  fallar(error: Error): void {
    if (!this.acabada) {
      this.acabada = true;
      this.datos = new Uint8Array(0);
      this.adelantados = [];
      this.mal(error);
    }
  }
}
