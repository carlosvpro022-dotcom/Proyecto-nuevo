//! Los mandos de juego conectados a este dispositivo, puestos en el PC.
//
// Se conectan por Bluetooth al telefono, y aqui se leen y se mandan. Los juegos del PC ven
// uno de Xbox por cada uno. Viajan enteros en cada mensaje, asi que perder uno no deja un
// boton pulsado; y el PC lo suelta todo si pasa un segundo sin saber de el.
//
// El primero en que se pulsa algo es el jugador 1, y el otro, el 2.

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
/** Lo que se espera antes de volver a intentar conectar uno que no pudo ser. */
const ENTRE_INTENTOS_MS = 5_000;
/** Cuantos admite el PC a la vez. */
const JUGADORES = 2;

const RARO = "No se reconoce ese mando. Sirven los de Xbox y PlayStation.";
const SIN_PULSAR = "Toque la pantalla y pulse un botón del mando.";
const DE_VUELTA = "Toque la pantalla para seguir con el mando.";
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

const pulsado = (mando: Gamepad): boolean => mando.buttons.some((boton) => boton.pressed);

/** Un sitio del PC para un mando. */
class Jugador {
  /** El mando que lo ocupa, por su numero en el navegador. */
  cual: number | null = null;
  /** Si el PC tiene ya el mando puesto. */
  puesto = false;
  pidiendo = false;
  ultimo = "";
  cambio = 0;
  mandado = 0;
  desde = -Infinity;
}

/** Los mandos de una sesion. */
export class Mando {
  private readonly conexion: Conexion;
  private readonly avisar: (aviso: string) => void;
  private readonly fin = new AbortController();
  private readonly jugadores = Array.from({ length: JUGADORES }, () => new Jugador());
  /** Los que no pudieron ser, y hasta cuando no se vuelve a intentar. */
  private readonly descartados = new Map<number, number>();
  private reloj = 0;
  private despierta: WakeLockSentinel | null = null;

  constructor(conexion: Conexion, avisar: (aviso: string) => void) {
    this.conexion = conexion;
    this.avisar = avisar;
    const opciones = { signal: this.fin.signal };
    addEventListener("gamepadconnected", ({ gamepad }) => this.aparece(gamepad), opciones);
    addEventListener(
      "gamepaddisconnected",
      ({ gamepad }) => {
        this.descartados.delete(gamepad.index);
        const jugador = this.de(gamepad.index);
        if (jugador) {
          this.quitar(jugador, "Mando desconectado.");
        }
      },
      opciones,
    );
    document.addEventListener(
      "visibilitychange",
      () => {
        const puestos = this.jugadores.filter(({ puesto }) => puesto);
        if (document.visibilityState === "hidden") {
          // Con la pagina tapada no se leen los mandos: que nada se quede pulsado. Se
          // manda una sola vez, asi que no puede perderse.
          cancelAnimationFrame(this.reloj);
          puestos.forEach((jugador) => this.mandar(jugador, NADA, true));
          return;
        }
        if (puestos.length) {
          this.noDormir();
          // Safari no vuelve a leer el mando hasta que se toca la pagina.
          if (navigator.maxTouchPoints) {
            this.avisar(DE_VUELTA);
          }
        }
        this.empezar();
      },
      opciones,
    );
  }

  /** Ya se puede hablar con el PC, por primera vez o al volver a conectar. */
  volver(): void {
    this.descartados.clear();
    for (const jugador of this.jugadores) {
      jugador.puesto = false;
      if (jugador.cual !== null) {
        void this.poner(jugador);
      }
    }
    this.empezar();
  }

  /** El PC no pudo poner el mando de un jugador como se le dijo. */
  fallo(numero: number): void {
    const jugador = this.jugadores[numero];
    if (!jugador?.puesto) {
      return;
    }
    jugador.puesto = false;
    if (performance.now() - jugador.desde > ENTRE_INTENTOS_MS) {
      void this.poner(jugador);
    } else {
      this.descartar(jugador, NO_CONTESTA);
    }
  }

  /** El PC quito el permiso. */
  negar(): void {
    for (const jugador of this.jugadores.filter(({ puesto }) => puesto)) {
      jugador.puesto = false;
      this.descartar(jugador, NEGADO);
    }
  }

  /** Acabo la sesion. El PC los desconecta solo. */
  soltar(): void {
    for (const jugador of this.jugadores) {
      jugador.puesto = false;
      this.quitar(jugador);
    }
    cancelAnimationFrame(this.reloj);
    this.fin.abort();
  }

  /** El que tiene ese mando, si lo tiene alguno. */
  private de(cual: number): Jugador | undefined {
    return this.jugadores.find((jugador) => jugador.cual === cual);
  }

  /** El navegador cuenta que hay un mando. */
  private aparece(mando: Gamepad): void {
    this.descartados.delete(mando.index);
    if (mando.mapping !== "standard") {
      this.avisar(RARO);
      return;
    }
    this.empezar();
    // Suele contarlo porque se pulso algo. Si no llega nada, Safari lo ve y no lo lee.
    setTimeout(() => {
      const sigue = navigator.getGamepads()[mando.index];
      const cabe = this.jugadores.some(({ cual }) => cual === null);
      if (sigue && cabe && !this.de(mando.index) && !this.descartados.has(mando.index)
        && !this.fin.signal.aborted) {
        this.avisar(SIN_PULSAR);
      }
    }, 1_000);
  }

  private async poner(jugador: Jugador): Promise<void> {
    if (jugador.pidiendo) {
      return;
    }
    jugador.pidiendo = true;
    try {
      await this.conectar(jugador, true);
    } catch (error) {
      // Si no hay conexion, se vuelve a pedir al volver.
      if (error instanceof Negado) {
        this.descartar(jugador, error.codigo === "permission_denied" ? NEGADO : NO_HAY);
      } else if (this.conexion.viva()) {
        this.descartar(jugador, NO_CONTESTA);
      }
      return;
    } finally {
      jugador.pidiendo = false;
    }
    jugador.puesto = true;
    if (jugador.cual === null) {
      // Se fue mientras se pedia.
      this.quitar(jugador);
      return;
    }
    jugador.desde = performance.now();
    jugador.ultimo = "";
    const numero = this.jugadores.indexOf(jugador) + 1;
    this.avisar(numero > 1 ? `Mando del jugador ${numero} conectado al PC.` : "Mando conectado al PC.");
    this.noDormir();
  }

  private conectar(jugador: Jugador, connected: boolean): Promise<unknown> {
    const player = this.jugadores.indexOf(jugador);
    return this.conexion.consultar({ op: "set_gamepad_connected", connected, player });
  }

  private empezar(): void {
    cancelAnimationFrame(this.reloj);
    this.mirar();
  }

  /** Los lee en cada imagen y manda lo que haga falta. Sin ninguno, se para. */
  private readonly mirar = (): void => {
    const mandos = [...navigator.getGamepads()].filter((uno) => uno?.mapping === "standard") as Gamepad[];
    if (!mandos.length) {
      return;
    }
    this.reloj = requestAnimationFrame(this.mirar);
    const ahora = performance.now();
    for (const mando of mandos) {
      const jugador = this.de(mando.index);
      if (jugador?.puesto) {
        this.contar(jugador, mando, ahora);
      } else if (!jugador && pulsado(mando) && ahora > (this.descartados.get(mando.index) ?? 0)) {
        const libre = this.jugadores.find(({ cual, pidiendo }) => cual === null && !pidiendo);
        if (libre) {
          libre.cual = mando.index;
          void this.poner(libre);
        }
      }
    }
  };

  private contar(jugador: Jugador, mando: Gamepad, ahora: number): void {
    const estado = leerMando(mando);
    const escrito = JSON.stringify(estado);
    if (escrito !== jugador.ultimo) {
      jugador.ultimo = escrito;
      jugador.cambio = ahora;
    }
    if (ahora - jugador.cambio < INSISTIR_MS || ahora - jugador.mandado >= LATIDO_MS) {
      this.mandar(jugador, estado);
    }
  }

  private mandar(jugador: Jugador, estado: EstadoDelMando, seguro = false): void {
    jugador.mandado = performance.now();
    const player = this.jugadores.indexOf(jugador);
    this.conexion.enviarEntrada({ kind: "gamepad", player, state: estado }, seguro);
  }

  /** No pudo ser. Se vuelve a intentar al pulsar algo, pero no enseguida. */
  private descartar(jugador: Jugador, aviso: string): void {
    if (jugador.cual !== null) {
      this.descartados.set(jugador.cual, performance.now() + ENTRE_INTENTOS_MS);
    }
    this.quitar(jugador, aviso);
  }

  /** Deja libre su sitio, y lo cuenta si hay algo que contar. */
  private quitar(jugador: Jugador, aviso = ""): void {
    if (jugador.puesto) {
      jugador.puesto = false;
      this.conectar(jugador, false).catch(() => {});
    }
    jugador.cual = null;
    if (this.jugadores.every(({ cual }) => cual === null)) {
      void this.despierta?.release().catch(() => {});
      this.despierta = null;
    }
    if (aviso) {
      this.avisar(aviso);
    }
  }

  /** Jugando no se toca la pantalla, y el telefono la apagaria. */
  private noDormir(): void {
    navigator.wakeLock?.request("screen").then(
      (bloqueo) => {
        void this.despierta?.release().catch(() => {});
        this.despierta = null;
        if (this.jugadores.some(({ puesto }) => puesto)) {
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
