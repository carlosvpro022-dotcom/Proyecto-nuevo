//! La conexion con el PC, que vuelve sola si se corta.
//
// Una `Sesion` vive lo que vive su canal cifrado, y ese no sobrevive a pasar del
// WiFi a los datos ni a que el telefono pare la pagina un rato. Aqui se abre otra en
// su lugar, entera: se autentica, el PC decide, y los dos firman la atadura del canal
// nuevo. **No se reaprovecha nada de la anterior**, porque una sesion que se pudiera
// retomar sin demostrar quien se es tambien la podria retomar otro.
//
// Solo se insiste cuando se perdio el camino. Si alguien dijo que no —la persona que
// esta en el PC, el PC o quien usa esta pagina—, se acabo.

import { Descarga } from "./descarga.js";
import type { Identidad } from "./identidad.js";
import { Rechazo, Senalizacion } from "./senalizacion.js";
import { type Calidad, type Host, type Observador, type PantallaVista, Sesion } from "./sesion.js";

/** Lo que se espera a que contesten el servidor o el PC. */
const PLAZO_MS = 10_000;
/** Lo que se espera a la persona del PC: el minuto que tiene, y algo de margen. */
const PLAZO_DE_LA_PERSONA_MS = 70_000;
/** Cuanto se insiste, contando solo el tiempo con la pagina a la vista. */
const INSISTIR_MS = 120_000;
/** Lo que se espera antes de cada intento. El primero, enseguida. */
const ESPERAS_MS = [0, 1_000, 2_000, 3_000];

/** Lo que cuenta una conexion. */
export interface Avisos extends Pick<Observador, "paso" | "pantalla" | "pantallas" | "sonido" | "sinSonido" | "sinRaton" | "sinMando"> {
  /** Se perdio el camino y se esta intentando volver. */
  volviendo(): void;
  /** Se habla con el PC, por primera vez o de nuevo. */
  conectado(): void;
  /** Se acabo, y por que. */
  fin(motivo: string): void;
}

/** Si volver a intentarlo no cambiaria nada. */
const definitivo = (error: unknown): boolean => error instanceof Rechazo && !error.pasajero;

const mensaje = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class Conexion {
  private readonly identidad: Identidad;
  private readonly servidor: string;
  private readonly host: Host;
  private readonly calidad: Calidad;
  private readonly nombre: string;
  private readonly avisos: Avisos;
  private sesion: Sesion | null = null;
  /** Que pantalla del PC se ve, para seguir en ella al volver. */
  private vista: PantallaVista | null = null;
  private cerrada = false;
  /** Cierra lo que haya a medias en el intento en curso. */
  private abandonar: (() => void) | null = null;
  /** Deja de esperar al siguiente intento. */
  private despertar: (() => void) | null = null;

  constructor(
    identidad: Identidad,
    servidor: string,
    host: Host,
    calidad: Calidad,
    nombre: string,
    avisos: Avisos,
  ) {
    this.identidad = identidad;
    this.servidor = servidor;
    this.host = host;
    this.calidad = calidad;
    this.nombre = nombre;
    this.avisos = avisos;
  }

  /** Conecta por primera vez. Aqui no se insiste: quien mira debe saber que falla. */
  async abrir(): Promise<void> {
    await this.intentar();
  }

  /** Abre una sesion entera, hasta poder hablar con el PC. */
  private async intentar(): Promise<void> {
    this.avisos.paso(`conectando a ${this.servidor}`);
    const sig = await Senalizacion.abrir(this.servidor, PLAZO_MS);
    let reloj = 0;
    const plazo = (ms: number): void => {
      clearTimeout(reloj);
      reloj = setTimeout(() => sig.cerrar("no contesto a tiempo"), ms);
    };
    this.abandonar = () => sig.cerrar();
    try {
      if (this.cerrada) {
        throw new Rechazo("se cancelo");
      }
      this.avisos.paso("socket abierto; autenticando");
      plazo(PLAZO_MS);
      const { iceServers } = await sig.autenticar(this.identidad, this.nombre);
      this.avisos.paso(`autenticado; ${iceServers.length} servidor(es) ICE`);

      plazo(PLAZO_DE_LA_PERSONA_MS);
      let enMarcha = false;
      let resolver = (): void => {};
      let rechazar = (_: Error): void => {};
      const lista = new Promise<void>((si, no) => {
        resolver = si;
        rechazar = no;
      });
      const sesion = await Sesion.abrir(sig, this.identidad, this.host, iceServers, {
        paso: (texto) => this.avisos.paso(texto),
        pantalla: (flujo) => this.avisos.pantalla(flujo),
        sonido: (flujo) => this.avisos.sonido(flujo),
        sinSonido: (aviso) => this.avisos.sinSonido(aviso),
        sinRaton: () => this.avisos.sinRaton(),
        sinMando: (jugador) => this.avisos.sinMando(jugador),
        pantallas: (vista) => {
          this.vista = vista;
          this.avisos.pantallas(vista);
        },
        lista: () => {
          enMarcha = true;
          resolver();
        },
        fin: (motivo, perdida) => {
          if (enMarcha) {
            this.acabo(motivo, perdida);
          } else {
            rechazar(perdida ? new Error(motivo) : new Rechazo(motivo));
          }
        },
      }, this.calidad, this.vista?.nombre ?? null);
      this.sesion = sesion;
      this.abandonar = () => sesion.terminar("se cancelo");
      clearTimeout(reloj);
      reloj = setTimeout(
        () => sesion.terminar("no se encontro ningun camino hasta el PC", true),
        PLAZO_MS,
      );
      await lista;
    } catch (error) {
      sig.cerrar();
      this.sesion = null;
      throw error;
    } finally {
      clearTimeout(reloj);
      this.abandonar = null;
    }
    this.avisos.conectado();
  }

  /** Termino una sesion que ya funcionaba. */
  private acabo(motivo: string, perdida: boolean): void {
    this.sesion = null;
    if (perdida) {
      void this.volver(motivo);
    } else {
      this.terminar(motivo);
    }
  }

  /** Lo intenta hasta que vuelve, alguien dice que no o pasa demasiado tiempo. */
  private async volver(motivo: string): Promise<void> {
    this.avisos.paso(`${motivo}; volviendo a conectar`);
    this.avisos.volviendo();
    let limite = performance.now() + INSISTIR_MS;
    for (let intento = 0; ; intento += 1) {
      await this.pausa(ESPERAS_MS[Math.min(intento, ESPERAS_MS.length - 1)] ?? 0);
      if (document.visibilityState === "hidden" && !this.cerrada) {
        // Sin nadie mirando no se abre una sesion: seria tener el PC a la vista de
        // una pagina olvidada. Al volver, el tiempo empieza a contar entonces.
        await this.aLaVista();
        limite = performance.now() + INSISTIR_MS;
        intento = 0;
      }
      if (this.cerrada) {
        return;
      }
      try {
        await this.intentar();
        return;
      } catch (error) {
        if (this.cerrada) {
          return;
        }
        if (definitivo(error)) {
          this.terminar(mensaje(error));
          return;
        }
        if (performance.now() > limite) {
          this.terminar(`no se pudo volver a conectar: ${mensaje(error)}`);
          return;
        }
        this.avisos.paso(`todavia no: ${mensaje(error)}`);
      }
    }
  }

  /** Espera, o menos si el telefono avisa de que ya hay red. */
  private async pausa(ms: number): Promise<void> {
    if (ms > 0) {
      await new Promise<void>((seguir) => {
        const reloj = setTimeout(seguir, ms);
        this.despertar = () => {
          clearTimeout(reloj);
          seguir();
        };
        addEventListener("online", this.despertar);
      });
      if (this.despertar) {
        removeEventListener("online", this.despertar);
        this.despertar = null;
      }
    }
  }

  /** Espera a que la pagina este a la vista. */
  private async aLaVista(): Promise<void> {
    await new Promise<void>((seguir) => {
      const mirar = (): void => {
        if (document.visibilityState === "visible") {
          document.removeEventListener("visibilitychange", mirar);
          seguir();
        }
      };
      document.addEventListener("visibilitychange", mirar);
      this.despertar = () => {
        document.removeEventListener("visibilitychange", mirar);
        seguir();
      };
    });
    this.despertar = null;
  }

  /** Si ahora mismo hay una sesion con el PC. */
  viva(): boolean {
    return this.sesion !== null;
  }

  /** Envia un evento de raton, teclado o mando. Sin sesion se pierde, y es lo correcto:
   *  lo que se pulso mirando una imagen parada no debe llegar despues. */
  enviarEntrada(evento: Record<string, unknown>, seguro = false): void {
    this.sesion?.enviarEntrada(evento, seguro);
  }

  /** Pasa a ver la siguiente pantalla del PC. */
  siguientePantalla(): void {
    this.sesion?.siguientePantalla();
  }

  /** Pide algo al PC y espera lo que conteste. */
  consultar(peticion: Record<string, unknown>): Promise<Record<string, unknown>> {
    return (
      this.sesion?.consultar(peticion) ?? Promise.reject(new Error("no hay conexion con el PC"))
    );
  }

  /** Empieza a traer un archivo del PC. */
  descargar(ruta: string, progreso: (parte: number) => void): Descarga {
    const descarga = new Descarga(progreso);
    if (this.sesion) {
      this.sesion.descargar(ruta, descarga);
    } else {
      descarga.fallar(new Error("no hay conexion con el PC"));
    }
    return descarga;
  }

  /** Ya no se quiere ese archivo. */
  dejarDescarga(descarga: Descarga): void {
    if (this.sesion) {
      this.sesion.dejarDescarga(descarga);
    } else {
      descarga.fallar(new Error("se cancelo"));
    }
  }

  fotogramas(): Promise<number> {
    return this.sesion?.fotogramasDecodificados() ?? Promise.resolve(0);
  }

  diagnostico(): Promise<Record<string, unknown>> {
    return this.sesion?.diagnostico() ?? Promise.resolve({});
  }

  /** Acaba la conexion por algo que paso, y lo cuenta. */
  terminar(motivo: string): void {
    if (!this.cerrada) {
      this.cerrar();
      this.avisos.fin(motivo);
    }
  }

  /** Cierra la conexion y deja de insistir. */
  cerrar(): void {
    this.cerrada = true;
    const { sesion, abandonar, despertar } = this;
    this.sesion = null;
    abandonar?.();
    despertar?.();
    sesion?.cerrar();
  }
}
