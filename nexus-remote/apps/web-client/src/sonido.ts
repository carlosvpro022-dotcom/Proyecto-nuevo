//! Oir lo que suena en el PC.
//
// Empieza siempre apagado: los navegadores solo dejan sonar despues de una pulsacion, y
// nadie quiere que el telefono suene sin avisar. Apagado, el PC no captura nada.

import type { Conexion } from "./conexion.js";
import { Negado, SONIDO_NEGADO } from "./sesion.js";

const NO_SE_PUDO = "No se pudo encender el sonido.";
const NO_SUENA = "Sonido encendido, pero ahora mismo no suena nada en el PC.";
const LLEGA = "Está llegando el sonido del PC. Si no lo oye, suba el volumen.";
const NO_ARRANCA = "Llega el sonido, pero el navegador no lo reproduce. Apáguelo y enciéndalo.";

/** Lo que se espera antes de contar si llega algo. */
const COMPROBAR_MS = 3_000;

export class Sonido {
  encendido = false;
  private readonly conexion: Conexion;
  private readonly altavoz: HTMLAudioElement;
  /** Cambio, y lo que hay que contar si no fue por pulsar el boton. */
  private readonly cambio: (aviso: string) => void;
  private comprobacion = 0;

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
    void this.comprobar();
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
      this.comprobacion += 1;
      this.altavoz.pause();
      void this.conexion.consultar({ op: "set_audio_enabled", enabled: false }).catch(() => {});
      this.cambio(aviso);
    }
  }

  /** Dice si de verdad llega sonido: "encendido" no basta para saber por que no se oye. */
  private async comprobar(): Promise<void> {
    this.comprobacion += 1;
    const esta = this.comprobacion;
    const antes = await this.recibidos();
    await new Promise((listo) => setTimeout(listo, COMPROBAR_MS));
    const luego = await this.recibidos();
    // Sin datos es que se esta volviendo a conectar: no hay nada cierto que decir.
    if (esta !== this.comprobacion || antes === null || luego === null) {
      return;
    }
    if (luego <= antes) {
      this.cambio(NO_SUENA);
    } else {
      this.cambio(this.altavoz.paused || this.altavoz.currentTime === 0 ? NO_ARRANCA : LLEGA);
    }
  }

  /** Paquetes de sonido recibidos, o `null` si no hay conexion. */
  private async recibidos(): Promise<number | null> {
    const { pistas } = await this.conexion.diagnostico().catch(() => ({ pistas: undefined }));
    if (!Array.isArray(pistas)) {
      return null;
    }
    const pista = (pistas as Record<string, unknown>[]).find(
      (una) => una["type"] === "inbound-rtp" && una["kind"] === "audio",
    );
    return Number(pista?.["packetsReceived"] ?? 0);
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
