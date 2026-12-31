//! Las carpetas que el PC comparte, y descargar de ellas.
//
// Aqui no se decide nada de seguridad: que se ve y que se puede descargar lo decide el
// PC en cada peticion. Los nombres de los archivos vienen de fuera, asi que solo se
// ponen como texto.

import type { Conexion } from "./conexion.js";
import { type Descarga, TOPE_DE_DESCARGA } from "./descarga.js";
import { Negado } from "./sesion.js";

/** Un elemento de una carpeta del PC. */
interface Entrada {
  name: string;
  is_dir: boolean;
  size_bytes: number;
  modified_at?: number;
  hidden?: boolean;
  path?: string;
}

/** Una carpeta en la que se ha entrado. */
interface Sitio {
  nombre: string;
  ruta: string;
}

const MOTIVOS: Record<string, string> = {
  permission_denied: "El PC no deja a este dispositivo ver archivos.",
  access_denied: "Esa carpeta ya no se comparte.",
  too_many_transfers: "Hay demasiadas descargas a la vez.",
};
const explicar = (error: unknown): string =>
  (error instanceof Negado && MOTIVOS[error.codigo]) || "No se pudo leer. Pruebe otra vez.";

/** Lo que el telefono necesita saber para ofrecer donde guardarlo. */
const TIPOS: Record<string, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  heic: "image/heic",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  txt: "text/plain",
  csv: "text/csv",
  zip: "application/zip",
};

const tamano = (bytes: number): string => {
  const unidades = ["B", "KB", "MB", "GB", "TB"];
  let cual = 0;
  let cuanto = bytes;
  while (cuanto >= 1000 && cual < unidades.length - 1) {
    cuanto /= 1024;
    cual += 1;
  }
  return `${cuanto.toLocaleString("es", { maximumFractionDigits: cuanto < 10 && cual ? 1 : 0 })} ${unidades[cual]}`;
};

const fecha = (cuando: number): string =>
  new Date(cuando).toLocaleString("es", { dateStyle: "medium", timeStyle: "short" });

const unir = (carpeta: string, nombre: string): string => {
  const barra = carpeta.includes("\\") ? "\\" : "/";
  return carpeta.endsWith(barra) ? carpeta + nombre : carpeta + barra + nombre;
};

/** Ofrece guardar un archivo. Hay que llamarlo desde una pulsacion. */
async function guardar(archivo: File): Promise<void> {
  // En un iPhone, compartir es lo que ensena "Guardar en Archivos" y "Guardar imagen".
  if (/iPhone|iPad|Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1
    && navigator.canShare?.({ files: [archivo] })) {
    try {
      await navigator.share({ files: [archivo] });
      return;
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
    }
  }
  const enlace = document.createElement("a");
  enlace.href = URL.createObjectURL(archivo);
  enlace.download = archivo.name;
  enlace.click();
  setTimeout(() => URL.revokeObjectURL(enlace.href), 60_000);
}

export class Explorador {
  private readonly conexion: Conexion;
  private readonly panel: HTMLElement;
  private readonly lista: HTMLElement;
  private readonly aviso: HTMLElement;
  private readonly barra: HTMLProgressElement;
  private readonly accion: HTMLButtonElement;
  private readonly camino: Sitio[] = [];
  private descarga: Descarga | null = null;
  /** Para no pintar una respuesta que llega cuando ya se mira otra carpeta. */
  private vuelta = 0;

  constructor(conexion: Conexion, panel: HTMLElement) {
    const de = <T extends HTMLElement>(cual: string): T => panel.querySelector<T>(cual) as T;
    this.conexion = conexion;
    this.panel = panel;
    this.lista = de("ul");
    this.aviso = de("#archivos-aviso");
    this.barra = de("progress");
    this.accion = de("#archivos-accion");
    de("#archivos-atras").onclick = () => {
      this.camino.pop();
      void this.mirar();
    };
    de("#archivos-cerrar").onclick = () => this.cerrar();
  }

  abrir(): void {
    this.panel.hidden = false;
    void this.mirar();
  }

  /** Se cierra, y se deja lo que se estuviera descargando. */
  cerrar(): void {
    this.panel.hidden = true;
    this.vuelta += 1;
    this.lista.replaceChildren();
    this.dejar();
    this.contar("");
  }

  private dejar(): void {
    const { descarga } = this;
    this.descarga = null;
    if (descarga) {
      this.conexion.dejarDescarga(descarga);
    }
  }

  private contar(texto: string, accion = "", hacer: (() => void) | null = null): void {
    this.aviso.textContent = texto;
    this.barra.hidden = true;
    this.accion.hidden = !hacer;
    this.accion.textContent = accion;
    this.accion.onclick = hacer;
    (this.aviso.parentElement as HTMLElement).hidden = !texto;
  }

  /** Ensena la carpeta en la que se esta, o desde donde se quedo la lista. */
  private async mirar(desde = 0): Promise<void> {
    const vuelta = ++this.vuelta;
    const aqui = this.camino.at(-1);
    (this.panel.querySelector("#archivos-atras") as HTMLElement).hidden = !aqui;
    (this.panel.querySelector("h1") as HTMLElement).textContent = aqui?.nombre ?? "Archivos del PC";
    if (desde === 0) {
      this.lista.replaceChildren(this.nota("Mirando…"));
    }
    let filas: HTMLElement[];
    try {
      const listado = await this.conexion.consultar({
        op: "list_dir",
        path: aqui?.ruta ?? "",
        offset: desde,
      });
      const entradas = listado["entries"] as Entrada[];
      filas = entradas.filter((e) => !e.hidden).map((e) => this.fila(e, aqui));
      const siguiente = desde + entradas.length;
      if (entradas.length > 0 && siguiente < Number(listado["total_entries"])) {
        const mas = this.boton("Ver más", "", () => {
          mas.remove();
          void this.mirar(siguiente);
        });
        filas.push(mas);
      } else if (listado["scan_truncated"] === true) {
        filas.push(this.nota("La carpeta es tan grande que no se ve entera."));
      } else if (desde === 0 && filas.length === 0) {
        filas.push(
          this.nota(
            aqui
              ? "Esta carpeta está vacía."
              : "El PC todavía no comparte ninguna carpeta. Se eligen allí, en Configuración, «Carpetas compartidas».",
          ),
        );
      }
    } catch (error) {
      filas = [this.nota(explicar(error))];
    }
    if (vuelta !== this.vuelta) {
      return;
    }
    if (desde === 0) {
      this.lista.replaceChildren(...filas);
      this.lista.scrollTop = 0;
    } else {
      this.lista.append(...filas);
    }
  }

  private nota(texto: string): HTMLElement {
    const linea = document.createElement("li");
    linea.textContent = texto;
    linea.className = "nota";
    return linea;
  }

  private boton(texto: string, detalle: string, hacer: () => void): HTMLElement {
    const linea = document.createElement("li");
    const boton = document.createElement("button");
    const nombre = document.createElement("span");
    const pie = document.createElement("small");
    boton.type = "button";
    nombre.textContent = texto;
    pie.textContent = detalle;
    boton.append(nombre, pie);
    boton.onclick = hacer;
    linea.append(boton);
    return linea;
  }

  private fila(entrada: Entrada, aqui: Sitio | undefined): HTMLElement {
    const ruta = entrada.path ?? unir(aqui?.ruta ?? "", entrada.name);
    if (entrada.is_dir) {
      return this.boton(`📁 ${entrada.name}`, "", () => {
        this.camino.push({ nombre: entrada.name, ruta });
        void this.mirar();
      });
    }
    const cuando = entrada.modified_at ? ` · ${fecha(entrada.modified_at)}` : "";
    return this.boton(entrada.name, tamano(entrada.size_bytes) + cuando, () => {
      void this.bajar(entrada, ruta);
    });
  }

  private async bajar(entrada: Entrada, ruta: string): Promise<void> {
    const { name, size_bytes } = entrada;
    this.dejar();
    if (size_bytes > TOPE_DE_DESCARGA) {
      this.contar(`«${name}» es demasiado grande: como mucho, ${tamano(TOPE_DE_DESCARGA)}.`);
      return;
    }
    const descarga = this.conexion.descargar(ruta, (parte) => {
      if (this.descarga === descarga) {
        this.barra.value = parte;
      }
    });
    this.descarga = descarga;
    this.contar(`Descargando «${name}»…`, "Cancelar", () => {
      this.dejar();
      this.contar("");
    });
    this.barra.value = 0;
    this.barra.hidden = false;
    try {
      const datos = await descarga.hecha;
      if (this.descarga === descarga) {
        this.descarga = null;
        const tipo = TIPOS[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
        const archivo = new File([datos], name, { type: tipo });
        this.contar(`«${name}» ya está aquí.`, "Guardar", () => void guardar(archivo));
      }
    } catch (error) {
      if (this.descarga === descarga) {
        this.descarga = null;
        const motivo = error instanceof Negado ? explicar(error) : "Se cortó. Pruebe otra vez.";
        this.contar(`«${name}» no se descargó. ${motivo}`);
      }
    }
  }
}
