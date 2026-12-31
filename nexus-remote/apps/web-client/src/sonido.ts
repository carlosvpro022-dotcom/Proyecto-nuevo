//! Oir lo que suena en el PC.
//
// Empieza siempre apagado: los navegadores solo dejan sonar despues de una pulsacion, y
// nadie quiere que el telefono suene sin avisar. Apagado, el PC no captura nada.

import type { Conexion } from "./conexion.js";
import { Negado, SONIDO_NEGADO } from "./sesion.js";

const NO_SE_PUDO = "No se pudo encender el sonido.";

export class Sonido {
  encendido = false;
  private readonly conexion: Conexion;
  private readonly altavoz: HTMLAudioElement;
  /** Cambio, y lo que hay que contar si no fue por pulsar el boton. */
  private readonly cambio: (aviso: string) => void;

  constructor(conexion: Conexion, altavoz: HTMLAudioElement, cambio: (aviso: string) => void) {
    this.conexion = conexion;
    this.altavoz = altavoz;
    this.cambio = cambio;
  }

  /** Llego la pista, por primera vez o al volver a conectar. */
  poner(flujo: MediaStream): void {
    this.altavoz.srcObject = flujo;
  }

  /** Enciende el sonido. Hay que llamarlo desde una pulsacion. */
  encender(): void {
    this.encendido = true;
    // Para que en un iPhone suene aunque tenga puesto el silencio, como un video.
    const { audioSession } = navigator as { audioSession?: { type: string } };
    if (audioSession) {
      audioSession.type = "playback";
    }
    this.pedir();
    this.cambio("Sonido encendido.");
  }

  /** Se volvio a conectar: si se estaba oyendo, que siga. */
  volver(): void {
    if (this.encendido) {
      this.pedir();
    }
  }

  apagar(aviso = ""): void {
    if (this.encendido) {
      this.encendido = false;
      this.altavoz.pause();
      void this.conexion.consultar({ op: "set_audio_enabled", enabled: false }).catch(() => {});
      this.cambio(aviso);
    }
  }

  private pedir(): void {
    // Sin esperar a que empiece: si en el PC no suena nada, puede tardar.
    this.altavoz.play().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        this.apagar("El navegador cortó el sonido. Vuelva a encenderlo.");
      }
    });
    this.conexion.consultar({ op: "set_audio_enabled", enabled: true }).catch((error: unknown) => {
      // Si se perdio la conexion, se vuelve a pedir al volver.
      if (error instanceof Negado) {
        this.apagar(error.codigo === "permission_denied" ? SONIDO_NEGADO : NO_SE_PUDO);
      }
    });
  }
}
