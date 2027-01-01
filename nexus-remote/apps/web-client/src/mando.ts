//! El mando de juego conectado a este dispositivo, puesto en el PC.
//
// El mando se conecta por Bluetooth al telefono, y aqui se lee y se manda. Los juegos del
// PC ven uno de Xbox. Viaja entero en cada mensaje, asi que perder uno no deja un boton
// pulsado; y el PC lo suelta todo si pasa un segundo sin saber de el.

import type { Conexion } from "./conexion.js";
import { Negado } from "./sesion.js";

/** Como esta el mando, tal como lo define el protocolo. */
export type EstadoDelMando = Record<
  "buttons" | "left_trigger" | "right_trigger" | "left_x" | "left_y" | "right_x" | "right_y",
  number
>;

/**
 * Que bit es cada boton, en el orden en que los da el navegador.
 *
 * El 6 y el 7 son los gatillos, que van con su recorrido.
 */
const BITS: readonly (readonly [boton: number, bit: number])[] = [
  [0, 12], [1, 13], [2, 14], [3, 15], // A, B, X, Y
  [4, 8], [5, 9], // los de arriba
  [8, 5], [9, 4], // vista y menu
  [10, 6], [11, 7], // las palancas, pulsadas
  [12, 0], [13, 1], [14, 2], [15, 3], // cruceta
];

/** Cada cuanto se repite aunque no cambie: el PC espera un segundo. */
const LATIDO_MS = 250;
/** Lo que se sigue mandando en cada imagen tras un cambio, por si se pierde alguno. */
const INSISTIR_MS = 150;
/** Lo que tiene que durar conectado para volver a intentarlo si el PC lo pierde. */
const ENTRE_INTENTOS_MS = 5_000;

const RARO = "No se reconoce ese mando. Sirven los de Xbox y PlayStation.";
const NO_HAY = "Al PC le falta ViGEmBus, lo que hace falta para el mando.";
const NEGADO = "El PC no deja a este dispositivo usar el mando. Se cambia en el PC, con el permiso del teclado.";
const NO_CONTESTA = "El PC no conectó el mando. Puede que haya que actualizar NEXUS REMOTE en el PC.";

/** Traduce lo que da el navegador a lo que espera el PC. */
export function leerMando(mando: Gamepad): EstadoDelMando {
  const acotar = (valor: number | undefined, tope: number): number =>
    Math.round(Math.max(-1, Math.min(1, valor ?? 0)) * tope);
  const eje = (n: number): number => acotar(mando.axes[n], 32_767);
  // En el navegador, hacia arriba es negativo. El `0 -` evita el cero negativo.
  const alReves = (n: number): number => 0 - eje(n);
  const gatillo = (n: number): number => Math.max(0, acotar(mando.buttons[n]?.value, 255));
  return {
    buttons: BITS.reduce((todos, [n, bit]) => (mando.buttons[n]?.pressed ? todos | (1 << bit) : todos), 0),
    left_trigger: gatillo(6),
    right_trigger: gatillo(7),
    left_x: eje(0),
    left_y: alReves(1),
    right_x: eje(2),
    right_y: alReves(3),
  };
}

/** El mando de una sesion. */
export class Mando {
  /** Si el PC tiene ya el mando puesto. */
  puesto = false;
  private readonly conexion: Conexion;
  private readonly avisar: (aviso: string) => void;
  private readonly fin = new AbortController();
  /** El que se usa, por su numero en el navegador. */
  private cual: number | null = null;
  private pidiendo = false;
  private ultimo = "";
  private cambio = 0;
  private mandado = 0;
  private desde = -Infinity;
  private reloj = 0;
  private despierta: WakeLockSentinel | null = null;

  constructor(conexion: Conexion, avisar: (aviso: string) => void) {
    this.conexion = conexion;
    this.avisar = avisar;
    const opciones = { signal: this.fin.signal };
    // Los navegadores no cuentan que hay un mando hasta que se pulsa algo en el.
    addEventListener("gamepadconnected", ({ gamepad }) => this.usar(gamepad), opciones);
    addEventListener(
      "gamepaddisconnected",
      ({ gamepad }) => {
        if (gamepad.index === this.cual) {
          this.quitar("Mando desconectado.");
          this.buscar();
        }
      },
      opciones,
    );
    document.addEventListener(
      "visibilitychange",
      () => {
        if (!this.puesto) {
          return;
        }
        if (document.visibilityState === "hidden") {
          // Con la pagina tapada no se lee el mando: que nada se quede pulsado. Se
          // manda una sola vez, asi que no puede perderse.
          cancelAnimationFrame(this.reloj);
          this.mandar(NADA, true);
        } else {
          this.noDormir();
          cancelAnimationFrame(this.reloj);
          this.mirar();
        }
      },
      opciones,
    );
  }

  /** Ya se puede hablar con el PC, por primera vez o al volver a conectar. */
  volver(): void {
    this.puesto = false;
    if (this.cual === null) {
      this.buscar();
    } else {
      void this.poner();
    }
  }

  /** El PC no pudo poner el mando como se le dijo. */
  fallo(): void {
    if (!this.puesto) {
      return;
    }
    this.puesto = false;
    if (performance.now() - this.desde > ENTRE_INTENTOS_MS) {
      void this.poner();
    } else {
      this.quitar(NO_CONTESTA);
    }
  }

  /** El PC quito el permiso. */
  negar(): void {
    if (this.puesto) {
      this.puesto = false;
      this.quitar(NEGADO);
    }
  }

  /** Acabo la sesion. El PC lo desconecta solo. */
  soltar(): void {
    this.puesto = false;
    this.quitar();
    this.fin.abort();
  }

  /** Mira si hay un mando que el navegador ya conocia. */
  private buscar(): void {
    const conocido = navigator.getGamepads?.().find((uno) => uno?.mapping === "standard");
    if (conocido) {
      this.usar(conocido);
    }
  }

  private usar(mando: Gamepad): void {
    if (this.cual !== null) {
      return;
    }
    if (mando.mapping !== "standard") {
      this.avisar(RARO);
      return;
    }
    this.cual = mando.index;
    void this.poner();
  }

  private async poner(): Promise<void> {
    if (this.pidiendo) {
      return;
    }
    this.pidiendo = true;
    try {
      await this.conexion.consultar({ op: "set_gamepad_connected", connected: true });
    } catch (error) {
      // Si no hay conexion, se vuelve a pedir al volver.
      if (error instanceof Negado) {
        this.quitar(error.codigo === "permission_denied" ? NEGADO : NO_HAY);
      } else if (this.conexion.viva()) {
        this.quitar(NO_CONTESTA);
      }
      return;
    } finally {
      this.pidiendo = false;
    }
    if (this.cual === null) {
      // Se fue mientras se pedia.
      this.puesto = true;
      this.quitar();
      return;
    }
    this.puesto = true;
    this.desde = performance.now();
    this.ultimo = "";
    this.avisar("Mando conectado al PC.");
    this.noDormir();
    cancelAnimationFrame(this.reloj);
    this.mirar();
  }

  /** Lo lee en cada imagen y manda lo que haga falta. */
  private readonly mirar = (): void => {
    if (!this.puesto || this.cual === null) {
      return;
    }
    this.reloj = requestAnimationFrame(this.mirar);
    const mando = navigator.getGamepads()[this.cual];
    if (!mando) {
      return;
    }
    const ahora = performance.now();
    const estado = leerMando(mando);
    const escrito = JSON.stringify(estado);
    if (escrito !== this.ultimo) {
      this.ultimo = escrito;
      this.cambio = ahora;
    }
    if (ahora - this.cambio < INSISTIR_MS || ahora - this.mandado >= LATIDO_MS) {
      this.mandar(estado);
    }
  };

  private mandar(estado: EstadoDelMando, seguro = false): void {
    this.mandado = performance.now();
    this.conexion.enviarEntrada({ kind: "gamepad", state: estado }, seguro);
  }

  /** Deja de usarlo, y lo cuenta si hay algo que contar. */
  private quitar(aviso = ""): void {
    cancelAnimationFrame(this.reloj);
    if (this.puesto) {
      this.puesto = false;
      this.conexion.consultar({ op: "set_gamepad_connected", connected: false }).catch(() => {});
    }
    this.cual = null;
    void this.despierta?.release().catch(() => {});
    this.despierta = null;
    if (aviso) {
      this.avisar(aviso);
    }
  }

  /** Jugando no se toca la pantalla, y el telefono la apagaria. */
  private noDormir(): void {
    navigator.wakeLock?.request("screen").then(
      (bloqueo) => {
        if (this.puesto) {
          this.despierta = bloqueo;
        } else {
          void bloqueo.release();
        }
      },
      () => {
        // Con poca bateria no se concede. Se juega igual.
      },
    );
  }
}

const NADA: EstadoDelMando = {
  buttons: 0,
  left_trigger: 0,
  right_trigger: 0,
  left_x: 0,
  left_y: 0,
  right_x: 0,
  right_y: 0,
};
