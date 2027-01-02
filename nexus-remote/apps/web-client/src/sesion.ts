//! Una sesion con el PC: negociar, atar y recibir la pantalla.
//
// ## El orden importa y es deliberado
//
// 1. Se pide sesion y el host decide (contra su registro local, no contra el
//    servidor).
// 2. Llega la oferta, se contesta y con eso quedan las dos huellas DTLS.
// 3. **Solo entonces** se firma la atadura de sesion: es lo que demuestra que
//    quien habla por este canal cifrado es el dueno de la clave.
// 4. El PC firma la suya, y aqui se comprueba contra la clave publica del PC,
//    que llega fuera de banda y nunca del servidor.
// 5. Con el PC comprobado **y** el canal de control abierto, se pide la
//    pantalla. Antes de eso no sale de aqui ni una tecla: si alguien se
//    hubiera puesto en medio, lo primero que veria seria una contrasena.

import type { Descarga } from "./descarga.js";
import { bytesAHex } from "./bytes.js";
import { type Identidad, verificarFirma } from "./identidad.js";
import {
  type MensajeDelServidor,
  PERMISOS_PEDIDOS,
  Rechazo,
  type Senalizacion,
} from "./senalizacion.js";
import {
  type DatosDeAtadura,
  huellaCanonica,
  huellaDeSdp,
  transcripcionDeAtadura,
  transcripcionDelHost,
} from "./transcripciones.js";

/** Canal por el que viajan las ordenes. */
export const CANAL_CONTROL = "control";

/**
 * Lo mas que se pide al PC. Si la red no da para tanto, el PC baja solo y vuelve a
 * subir cuando se puede.
 */
export const CALIDADES = {
  /** Cada pixel de la pantalla, hasta 60 veces por segundo. */
  nitida: {
    target_fps: 60,
    target_bitrate_kbps: 20_000,
    scale_percent: 100,
    allow_adaptive_downscale: true,
  },
  /** Para una red lenta, o para gastar pocos datos. */
  ligera: {
    target_fps: 30,
    target_bitrate_kbps: 2_500,
    scale_percent: 60,
    allow_adaptive_downscale: true,
  },
};
export type Calidad = keyof typeof CALIDADES;
/** Canal por el que viaja el raton y el teclado. */
export const CANAL_ENTRADA = "input";
/** Canal de los movimientos del raton: lo que se pierde no se repite. */
export const CANAL_PUNTERO = "pointer";
/** Canal de los archivos que vienen del PC. */
const CANAL_ARCHIVOS = "files";
/** Lo que tiene que parar el raton para asegurar donde se quedo. */
const PARADO_MS = 100;

/** Veces que se reintenta una pantalla que se rompe. */
const MAX_REANUDACIONES = 5;
/** Espera antes de volver a pedir la pantalla. */
const ESPERA_DE_REANUDACION_MS = 1_000;

/** Lo que se espera a que un canal interrumpido vuelva por si mismo. */
const GRACIA_MS = 3_000;
/** Cada cuanto se pregunta algo al PC, para saber que sigue ahi. */
const LATIDO_MS = 2_000;
/** Preguntas seguidas sin contestar con las que se da por perdido el camino. */
const LATIDOS_PERDIDOS = 3;
/** Lo que puede tardar en llegar lo que paso mientras la pagina estaba parada. */
const RECIEN_VUELTA_MS = 10_000;

/** Desde cuando esta la pagina a la vista. */
let alaVistaDesde = -RECIEN_VUELTA_MS;
document.addEventListener("visibilitychange", () => {
  alaVistaDesde = performance.now();
});

/** Lo que se espera a que el PC conteste a algo que se le consulta. */
const PLAZO_DE_CONSULTA_MS = 5_000;

/** El PC no hizo lo que se le pidio, y con que codigo lo dijo. */
export class Negado extends Error {
  readonly codigo: string;

  constructor(codigo: string) {
    super(`el PC no lo hizo: ${codigo}`);
    this.codigo = codigo;
  }
}

/** Quien espera una respuesta del PC. */
interface Consulta {
  bien(respuesta: Record<string, unknown>): void;
  mal(error: Error): void;
}

/** El PC al que conectarse. */
export interface Host {
  /** Identificador del PC. */
  readonly id: string;
  /**
   * Clave publica del PC, en hexadecimal.
   *
   * Tiene que venir del propio PC (su pantalla, su codigo QR) y nunca del
   * servidor: si se la diera el servidor, uno manipulado daria la suya y la
   * comprobacion no demostraria nada.
   */
  readonly clavePublicaHex: string;
}

/** Una pantalla del PC. */
interface Pantalla {
  index: number;
  name: string;
  is_primary: boolean;
}

/** Que pantalla del PC se ve, de las que hay. */
export interface PantallaVista {
  /** Su nombre, que no cambia aunque se quiten otras. */
  readonly nombre: string;
  /** Su posicion en la lista, desde cero. */
  readonly cual: number;
  readonly cuantas: number;
}

/** Lo que se dice si este dispositivo no puede oir el PC. */
export const SONIDO_NEGADO = "El PC no deja a este dispositivo oír el sonido.";

/** Lo que una sesion va contando de si misma. */
export interface Observador {
  /** Un paso que se completo, en lenguaje llano. */
  paso(texto: string): void;
  /** Llego la pista de video. */
  pantalla(flujo: MediaStream): void;
  /** Llego la pista de sonido, que no trae nada hasta que se pide. */
  sonido(flujo: MediaStream): void;
  /** El PC ya no envia el sonido, y por que. */
  sinSonido(aviso: string): void;
  /** Windows no acepta el raton que se le manda desde aqui. */
  sinRaton(): void;
  /** El PC no pudo poner el mando de ese jugador como se le dijo; sin jugador, ya no
   *  deja usar ninguno. */
  sinMando(jugador: number | null): void;
  /** Se ve otra pantalla del PC, o hay mas o menos que antes. */
  pantallas(vista: PantallaVista): void;
  /** El PC demostro quien es y se le puede hablar. */
  lista(): void;
  /**
   * La sesion termino, y por que.
   *
   * `perdida` es que se perdio el camino sin que nadie quisiera acabar.
   */
  fin(motivo: string, perdida: boolean): void;
  /** El host conto algo por el canal de control. */
  evento?(evento: Record<string, unknown>): void;
}

/** Pide el sonido en estereo: si no se dice, el navegador lo mezcla en un canal. */
function enEstereo(sdp: string): string {
  const opus = /a=rtpmap:(\d+) opus\//i.exec(sdp)?.[1];
  return opus ? sdp.replace(new RegExp(`(a=fmtp:${opus} [^\\r\\n]*)`), "$1;stereo=1") : sdp;
}

/** Una sesion establecida con el PC. */
export class Sesion {
  private readonly pc: RTCPeerConnection;
  private readonly sig: Senalizacion;
  private readonly observador: Observador;
  private control: RTCDataChannel | null = null;
  private entrada: RTCDataChannel | null = null;
  private puntero: RTCDataChannel | null = null;
  /** Lo ultimo que se movio por el canal que pierde cosas, si no se ha asegurado. */
  private sinAsegurar: Record<string, unknown> | null = null;
  private parado = 0;
  private siguienteId = 1;
  /** Lo que se le ha consultado al PC y no ha contestado, por su numero. */
  private readonly consultas = new Map<number, Consulta>();
  /** Los archivos que estan llegando. */
  private readonly descargas = new Set<Descarga>();
  /** Candidatos propios que se han enviado, para poder diagnosticar. */
  readonly enviados: string[] = [];
  /** Candidatos del host que se han recibido. */
  readonly recibidos: string[] = [];
  /** Si la firma del PC cuadro con su clave. Hasta entonces no se envia nada. */
  private hostComprobado = false;
  /** Si la sesion ya se cerro. */
  private acabada = false;
  /** Con que nombre la conoce el servidor, mientras la conozca. */
  private enElServidor: string | null = null;
  /** Veces que se ha vuelto a pedir la pantalla tras romperse. */
  private reanudaciones = 0;
  /** Caminos propios que esperan a que la respuesta este enviada. */
  private readonly encolados: RTCIceCandidate[] = [];
  /** Si la respuesta ya salio. */
  private respondido = false;

  /** Espera a que vuelva un canal interrumpido. */
  private gracia = 0;

  /** Pregunta al PC cada poco. */
  private latido = 0;
  /** Preguntas hechas desde la ultima vez que el PC dijo algo. */
  private sinContestar = 0;

  private readonly calidad: Calidad;
  /** Las pantallas del PC, tal como las conto la ultima vez. */
  private pantallas: Pantalla[] = [];
  /** El nombre de la que se quiere ver, o nada para la principal. */
  private vista: string | null;
  /** Si la imagen espera a saber que numero tiene la pantalla que se quiere. */
  private pedirAlSaber = false;

  private constructor(
    pc: RTCPeerConnection,
    sig: Senalizacion,
    observador: Observador,
    calidad: Calidad,
    vista: string | null,
  ) {
    this.pc = pc;
    this.sig = sig;
    this.observador = observador;
    this.calidad = calidad;
    this.vista = vista;
  }

  /**
   * Abre una sesion contra un host y la lleva hasta ver la pantalla.
   *
   * Vuelve en cuanto el PC la acepta; lo demas sigue ocurriendo en segundo
   * plano hasta que se cierre, y lo cuenta el observador. `vista` es el nombre de la
   * pantalla que se quiere ver.
   */
  static async abrir(
    sig: Senalizacion,
    identidad: Identidad,
    host: Host,
    iceServers: RTCIceServer[],
    observador: Observador,
    calidad: Calidad,
    vista: string | null,
  ): Promise<Sesion> {
    sig.enviar({
      type: "request_session",
      host_id: host.id,
      requested_permissions: PERMISOS_PEDIDOS,
    });
    observador.paso("esperando al PC; si pide aceptar la sesion, hagalo alli");
    const aceptada = await sig.esperarTipo("session_accepted");
    const sesionId = String(aceptada["session_id"]);
    const pc = new RTCPeerConnection({ iceServers });
    const sesion = new Sesion(pc, sig, observador, calidad, vista);
    sesion.enElServidor = sesionId;
    observador.paso(`el PC acepto la sesion ${sesionId.slice(0, 8)}`);

    pc.ontrack = (evento) => {
      const flujo = evento.streams[0] ?? new MediaStream([evento.track]);
      if (evento.track.kind === "audio") {
        observador.sonido(flujo);
        return;
      }
      observador.paso("llego la pista de video");
      observador.pantalla(flujo);
    };
    pc.ondatachannel = (evento) => {
      observador.paso(`el PC abrio el canal "${evento.channel.label}"`);
      sesion.registrarCanal(evento.channel);
    };
    pc.onicecandidate = (evento) => {
      if (evento.candidate) {
        sesion.enviados.push(evento.candidate.candidate);
        // Ni uno antes de la respuesta: hasta que el otro extremo la procesa no
        // tiene con que relacionar un camino, y recibirlo antes es un error
        // para el. Se guardan y salen en cuanto la respuesta esta enviada.
        sesion.encolar(sesionId, evento.candidate);
      }
    };
    pc.onconnectionstatechange = () => {
      clearTimeout(sesion.gracia);
      const perder = (): void => sesion.terminar("se perdio la conexion con el PC", true);
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        perder();
      } else if (pc.connectionState === "disconnected") {
        observador.paso("la conexion con el PC se interrumpio");
        // Por si solo tardaria medio minuto en darse por perdido.
        sesion.gracia = setTimeout(perder, GRACIA_MS);
      }
    };

    sesion.atender(sesionId, identidad, host).catch((error: unknown) => {
      sesion.terminar(
        error instanceof Error ? error.message : String(error),
        !(error instanceof Rechazo),
      );
    });
    return sesion;
  }

  /** Guarda un camino propio, o lo envia si ya se puede. */
  private encolar(sesionId: string, candidato: RTCIceCandidate): void {
    if (!this.respondido) {
      this.encolados.push(candidato);
      return;
    }
    this.sig.enviar({
      type: "ice_candidate",
      session_id: sesionId,
      candidate: candidato.candidate,
      sdp_mid: candidato.sdpMid,
    });
  }

  /** Suelta los caminos guardados: la respuesta ya esta enviada. */
  private soltarCaminos(sesionId: string): void {
    this.respondido = true;
    for (const candidato of this.encolados.splice(0)) {
      this.encolar(sesionId, candidato);
    }
  }

  /** Registra un canal de datos que abrio el host. */
  private registrarCanal(canal: RTCDataChannel): void {
    if (canal.label === CANAL_CONTROL) {
      this.control = canal;
      // El PC manda su JSON en binario. Leido como texto seria "[object
      // ArrayBuffer]", y sus avisos se perderian sin que nadie lo notase.
      canal.binaryType = "arraybuffer";
      canal.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) =>
        this.recibirControl(typeof data === "string" ? data : new TextDecoder().decode(data));
      canal.onopen = () => {
        this.observador.paso("canal de control abierto");
        this.empezarSiSePuede();
      };
      // Es por donde se nota enseguida que el PC cerro, aunque no haya servidor
      // que lo cuente.
      canal.onclose = () => this.terminar("el PC cerro la sesion", this.sinNoticias());
    } else if (canal.label === CANAL_ENTRADA) {
      this.entrada = canal;
    } else if (canal.label === CANAL_PUNTERO) {
      this.puntero = canal;
    } else if (canal.label === CANAL_ARCHIVOS) {
      canal.binaryType = "arraybuffer";
      canal.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
        for (const descarga of this.descargas) {
          descarga.recibir(data);
        }
      };
    }
  }

  /** Atiende la senalizacion de la sesion hasta que se cierre. */
  private async atender(sesionId: string, identidad: Identidad, host: Host): Promise<void> {
    for (;;) {
      let mensaje: MensajeDelServidor;
      try {
        mensaje = await this.sig.siguiente();
      } catch (error) {
        this.enElServidor = null;
        if (this.acabada || !this.enPie()) {
          throw error;
        }
        // El servidor sirve para encontrarse. Ya encontrados, no hace falta.
        this.observador.paso("se perdio el servidor; la sesion sigue, va directa al PC");
        return;
      }
      // Cerrar la sesion cierra tambien el socket: lo que quedase en la cola ya
      // no es de nadie.
      if (this.acabada) {
        return;
      }

      switch (mensaje.type) {
        case "offer": {
          await this.pc.setRemoteDescription({ type: "offer", sdp: String(mensaje["sdp"]) });
          const respuesta = await this.pc.createAnswer();
          respuesta.sdp = enEstereo(respuesta.sdp ?? "");
          await this.pc.setLocalDescription(respuesta);
          this.sig.enviar({
            type: "answer",
            session_id: sesionId,
            sdp: this.pc.localDescription?.sdp ?? respuesta.sdp ?? "",
          });
          this.soltarCaminos(sesionId);
          this.observador.paso("oferta contestada");
          await this.atar(sesionId, identidad, host);
          break;
        }
        case "ice_candidate": {
          const candidato = String(mensaje["candidate"]);
          this.recibidos.push(candidato);
          const sdpMid = mensaje["sdp_mid"];
          await this.pc.addIceCandidate({
            candidate: candidato,
            ...(typeof sdpMid === "string" ? { sdpMid } : {}),
          });
          break;
        }
        case "peer_auth":
          await this.comprobarAlHost(mensaje, sesionId, identidad, host);
          break;
        case "peer_gone":
          this.enElServidor = null;
          if (mensaje["link_lost"] === true && this.enPie()) {
            this.observador.paso("el PC perdio el servidor; la sesion sigue");
            break;
          }
          this.terminar(
            "el PC se desconecto",
            mensaje["link_lost"] === true || this.sinNoticias(),
          );
          return;
        // El servidor explica por que rechaza algo. Ignorarlo deja fallos
        // invisibles: la sesion parece seguir y en realidad le falta una pieza.
        case "error":
          this.observador.paso(
            `el servidor rechazo un mensaje de la sesion: ${String(mensaje["code"])} ` +
              `(${String(mensaje["message"])})`,
          );
          break;
        default:
          break;
      }
    }
  }

  /** Firma la atadura de sesion y la envia. */
  private async atar(sesionId: string, identidad: Identidad, host: Host): Promise<void> {
    const datos = this.datosDeAtadura(sesionId, identidad, host);
    const firma = await identidad.firmar(transcripcionDeAtadura(datos));

    this.sig.enviar({
      type: "peer_auth",
      session_id: sesionId,
      fingerprint: huellaCanonica(datos.miHuella),
      signature_hex: bytesAHex(firma),
    });
    this.observador.paso("atadura de sesion firmada y enviada");
  }

  /** Lo que ata esta sesion a este canal cifrado, tal como se ve desde aqui. */
  private datosDeAtadura(sesionId: string, identidad: Identidad, host: Host): DatosDeAtadura {
    const miSdp = this.pc.localDescription?.sdp;
    const suSdp = this.pc.remoteDescription?.sdp;
    if (!miSdp || !suSdp) {
      throw new Error("no hay descripciones con las que atar la sesion");
    }
    return {
      sesionId,
      miId: identidad.dispositivoId,
      hostId: host.id,
      miHuella: huellaDeSdp(miSdp),
      huellaDelHost: huellaDeSdp(suSdp),
    };
  }

  /** Comprueba que quien esta al otro lado es el PC y no alguien en medio. */
  private async comprobarAlHost(
    prueba: MensajeDelServidor,
    sesionId: string,
    identidad: Identidad,
    host: Host,
  ): Promise<void> {
    const datos = this.datosDeAtadura(sesionId, identidad, host);
    // La huella que declara no hace falta compararla aparte: la transcripcion se
    // construye con la que negocio este navegador, y la firma cubre esa.
    const cuadra = await verificarFirma(
      host.clavePublicaHex,
      transcripcionDelHost(datos),
      String(prueba["signature_hex"]),
    ).catch(() => false);
    if (!cuadra) {
      this.terminar(
        "la identidad del PC no cuadra: o la clave del PC esta mal copiada, o alguien " +
          "se ha puesto en medio. No se ha enviado nada",
      );
      return;
    }
    this.hostComprobado = true;
    this.observador.paso("identidad del PC comprobada");
    this.empezarSiSePuede();
  }

  /** Pide la pantalla cuando se cumplen las dos condiciones, en cualquier orden. */
  private empezarSiSePuede(): void {
    if (this.lista()) {
      this.observador.paso("se pide la pantalla");
      // Antes que la pantalla: cambiarla despues obligaria a empezar de nuevo.
      this.pedir({ op: "set_quality", profile: CALIDADES[this.calidad] });
      this.pedir({ op: "list_monitors" });
      if (this.vista === null) {
        this.pedir({ op: "start_screen" });
      } else {
        this.pedirAlSaber = true;
      }
      this.observador.lista();
      this.latido = setInterval(() => this.preguntar(), LATIDO_MS);
    }
  }

  /**
   * Comprueba que el PC sigue recibiendo **y** contestando.
   *
   * No basta con lo que dice el navegador. Al cambiar de red, lo que sale de aqui
   * llega al PC desde la direccion nueva y el contesta a los sondeos, asi que el
   * navegador se cree conectado; pero la imagen sigue yendo a la direccion vieja
   * hasta que el PC se rinde, medio minuto despues.
   */
  private preguntar(): void {
    if (document.visibilityState === "hidden") {
      this.sinContestar = 0;
      return;
    }
    if (this.sinContestar >= LATIDOS_PERDIDOS) {
      this.terminar("el PC dejo de contestar", true);
      return;
    }
    this.sinContestar += 1;
    this.pedir({ op: "list_monitors" });
  }

  /** Si ya se puede hablar con el PC: comprobado y con canal. */
  lista(): boolean {
    return this.hostComprobado && this.control?.readyState === "open";
  }

  /** Si se habla con el PC directamente, sin necesitar ya al servidor. */
  private enPie(): boolean {
    return this.lista() && this.pc.connectionState === "connected";
  }

  /**
   * Si el PC pudo cerrar solo por no saber nada de aqui.
   *
   * Cuando alguien corta alli, el PC lo explica antes. Un cierre sin explicacion
   * con el canal sano se toma igual por una decision suya. Pero un telefono para la
   * pagina al cambiar de aplicacion, y entonces el PC cierra porque no le contestan.
   */
  private sinNoticias(): boolean {
    return (
      this.pc.connectionState !== "connected" ||
      document.visibilityState === "hidden" ||
      performance.now() - alaVistaDesde < RECIEN_VUELTA_MS
    );
  }

  /** Acaba la sesion por algo que paso, y lo cuenta. */
  terminar(motivo: string, perdida = false): void {
    if (!this.acabada) {
      this.cerrar();
      this.observador.fin(motivo, perdida);
    }
  }

  /** Atiende lo que llega por el canal de control. */
  private recibirControl(texto: string): void {
    this.sinContestar = 0;
    let sobre: { payload?: Record<string, unknown> };
    try {
      sobre = JSON.parse(texto) as { payload?: Record<string, unknown> };
    } catch {
      return;
    }
    const carga = sobre.payload;
    const respuesta = carga?.["response"] as Record<string, unknown> | undefined;
    const consulta = respuesta && this.consultas.get(Number(carga?.["id"]));
    if (consulta) {
      if (respuesta["result"] === "denied") {
        consulta.mal(new Negado(String(respuesta["code"])));
      } else {
        consulta.bien(respuesta);
      }
    }
    if (respuesta?.["code"] === "injection_failed") {
      const deQuien = this.recientes.get(Number(carga?.["id"]));
      if (deQuien !== undefined) {
        this.recientes.clear();
      }
      if (deQuien === "raton") {
        this.observador.sinRaton();
      } else if (deQuien !== undefined) {
        this.observador.sinMando(deQuien);
      }
    }
    if (respuesta?.["result"] === "monitors") {
      this.recibirPantallas(respuesta["layout"] as Pantalla[]);
    }
    if (carga?.["channel"] !== "event") {
      return;
    }
    if (carga["event"] === "monitors_changed") {
      this.recibirPantallas(carga["layout"] as Pantalla[]);
    }
    if (["cancelled", "failed"].includes(String(carga["state"]))
      || carga["event"] === "transfer_failed") {
      for (const descarga of [...this.descargas].filter((d) => d.id === carga["transfer_id"])) {
        descarga.fallar(new Error("el PC la corto"));
      }
    }
    if (carga["event"] === "screen_stopped") {
      this.reanudar(String(carga["reason"]));
    }
    if (carga["event"] === "sound_stopped") {
      this.observador.sinSonido("El PC no tiene ninguna salida de sonido que oír.");
    }
    if (carga["event"] === "permissions_changed" && Array.isArray(carga["permissions"])) {
      if (!carga["permissions"].includes("receive_audio")) {
        this.observador.sinSonido(SONIDO_NEGADO);
      }
      if (!carga["permissions"].includes("control_keyboard")) {
        this.observador.sinMando(null);
      }
    }
    if (carga["event"] === "closing") {
      this.terminar(`el PC cerro la sesion: ${String(carga["reason"])}`);
    }
    this.observador.evento?.(carga);
  }

  /**
   * El PC conto que pantallas tiene.
   *
   * Los numeros se corren al quitar una, asi que se sigue a la que se veia por el
   * nombre. Si ya no esta, la principal, que es lo mismo que decide el PC.
   */
  private recibirPantallas(ahora: Pantalla[]): void {
    const primera = this.pantallas.length === 0;
    if (JSON.stringify(ahora) !== JSON.stringify(this.pantallas)) {
      this.pantallas = ahora;
      const quedan = ahora.find((p) => p.name === this.vista);
      const elegida = quedan ?? ahora.find((p) => p.is_primary) ?? ahora[0];
      if (elegida) {
        // Tras volver a conectar, el PC no sabe cual se estaba viendo.
        this.ver(elegida, !primera || quedan !== undefined);
      }
    }
    if (primera && this.pedirAlSaber) {
      this.pedirAlSaber = false;
      this.pedir({ op: "start_screen" });
    }
  }

  /** Pasa a la siguiente pantalla del PC. */
  siguientePantalla(): void {
    const cual = this.pantallas.findIndex((p) => p.name === this.vista);
    const siguiente = this.pantallas[(cual + 1) % this.pantallas.length];
    if (siguiente) {
      this.ver(siguiente, true);
    }
  }

  private ver(pantalla: Pantalla, decirlo: boolean): void {
    this.vista = pantalla.name;
    if (decirlo) {
      this.pedir({ op: "select_monitor", index: pantalla.index });
    }
    this.observador.pantallas({
      nombre: pantalla.name,
      cual: this.pantallas.indexOf(pantalla),
      cuantas: this.pantallas.length,
    });
  }

  /**
   * El PC dejo de capturar: se vuelve a pedir la pantalla, sin insistir de mas.
   *
   * Suele ser pasajero —un cambio de resolucion, un monitor que se
   * desenchufa—, y obligar a reconectar por eso seria peor que esperar.
   */
  private reanudar(motivo: string): void {
    this.reanudaciones += 1;
    if (this.reanudaciones > MAX_REANUDACIONES) {
      this.observador.paso(`el PC no consigue capturar la pantalla: ${motivo}`);
      return;
    }
    this.observador.paso(`el PC dejo de enviar la pantalla (${motivo}); se vuelve a pedir`);
    setTimeout(() => this.pedir({ op: "start_screen" }), ESPERA_DE_REANUDACION_MS);
  }

  /** Pide al PC un archivo, que llega por su propio canal. */
  descargar(ruta: string, descarga: Descarga): void {
    this.descargas.add(descarga);
    const quitar = (): boolean => this.descargas.delete(descarga);
    descarga.hecha.then(quitar, quitar);
    this.consultar({ op: "download_start", path: ruta }).then(
      (respuesta) => {
        const id = String(respuesta["transfer_id"]);
        if (this.descargas.has(descarga)) {
          descarga.empezar(id, Number(respuesta["size_bytes"]));
        }
        // Se cancelo antes de que contestara, o no cabe.
        if (descarga.id === null) {
          this.pedir({ op: "transfer_cancel", transfer_id: id });
        }
      },
      (error: Error) => descarga.fallar(error),
    );
  }

  /** Ya no se quiere ese archivo: que el PC deje de enviarlo. */
  dejarDescarga(descarga: Descarga): void {
    if (this.descargas.delete(descarga) && descarga.id !== null) {
      this.pedir({ op: "transfer_cancel", transfer_id: descarga.id });
    }
    descarga.fallar(new Error("se cancelo"));
  }

  /** Pide algo al PC y espera lo que conteste. */
  consultar(peticion: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((bien, mal) => {
      const id = this.pedir(peticion);
      if (id === null) {
        mal(new Error("no hay conexion con el PC"));
        return;
      }
      const reloj = setTimeout(
        () => this.consultas.get(id)?.mal(new Error("el PC no contesto")),
        PLAZO_DE_CONSULTA_MS,
      );
      const acabar = (): void => {
        clearTimeout(reloj);
        this.consultas.delete(id);
      };
      this.consultas.set(id, {
        bien: (respuesta) => {
          acabar();
          bien(respuesta);
        },
        mal: (error) => {
          acabar();
          mal(error);
        },
      });
    });
  }

  /** Envia una peticion por el canal de control. Dice con que numero, si salio. */
  pedir(peticion: Record<string, unknown>): number | null {
    if (!this.control || !this.lista()) {
      return null;
    }
    const id = this.siguienteId;
    this.siguienteId += 1;
    this.control.send(
      JSON.stringify({
        v: 1,
        ts: Date.now(),
        payload: { channel: "request", id, request: peticion },
      }),
    );
    return id;
  }

  /**
   * Envia un evento de raton, teclado o mando.
   *
   * Los movimientos van por un canal que no repite lo que se pierde: por el otro, uno
   * perdido deja parado el cursor hasta que se repite, con todos los demas detras. Un
   * clic, en cambio, tiene que caer en su sitio, asi que antes de cualquier otra cosa
   * se repite la ultima posicion por el canal seguro. Con `seguro`, lo que se manda no
   * se pierde aunque sea de los que pueden perderse.
   */
  enviarEntrada(evento: Record<string, unknown>, seguro = false): void {
    if (!this.hostComprobado || this.entrada?.readyState !== "open") {
      return;
    }
    // Un PC con una version anterior no abre el canal nuevo.
    if (evento["kind"] === "pointer_move" && this.puntero?.readyState === "open") {
      this.sinAsegurar = evento;
      clearTimeout(this.parado);
      this.parado = setTimeout(() => this.asegurar(), PARADO_MS);
      // Si el anterior no ha salido, este haria cola: saldra el siguiente.
      if (this.puntero.bufferedAmount === 0) {
        this.mandarEntrada(this.puntero, evento);
      }
      return;
    }
    // El mando va entero cada vez y se repite: perder uno no importa, y esperarlo si.
    if (evento["kind"] === "gamepad" && !seguro) {
      const canal = this.puntero?.readyState === "open" ? this.puntero : this.entrada;
      if (canal.bufferedAmount === 0) {
        this.mandarEntrada(canal, evento);
      }
      return;
    }
    this.asegurar();
    this.mandarEntrada(this.entrada, evento);
  }

  /** Manda por el canal seguro la ultima posicion del raton, si no se ha hecho ya. */
  private asegurar(): void {
    clearTimeout(this.parado);
    const evento = this.sinAsegurar;
    this.sinAsegurar = null;
    if (evento && this.entrada?.readyState === "open") {
      this.mandarEntrada(this.entrada, evento);
    }
  }

  /** Ordenes mandadas hace poco y de quien eran, del raton o del mando de que jugador, por
   *  si el PC dice que alguna no pudo ser. */
  private readonly recientes = new Map<number, "raton" | number>();

  private mandarEntrada(canal: RTCDataChannel, evento: Record<string, unknown>): void {
    const id = this.siguienteId;
    this.siguienteId += 1;
    const deMando = evento["kind"] === "gamepad";
    if (deMando || String(evento["kind"]).startsWith("pointer_")) {
      // El PC solo contesta si algo va mal: basta con recordar los ultimos.
      if (this.recientes.size > 500) {
        this.recientes.clear();
      }
      this.recientes.set(id, deMando ? Number(evento["player"]) : "raton");
    }
    canal.send(
      JSON.stringify({
        v: 1,
        ts: Date.now(),
        payload: { channel: "request", id, request: { op: "input", event: evento } },
      }),
    );
  }

  /** Estadisticas de la pista de video, para saber si de verdad se decodifica. */
  async fotogramasDecodificados(): Promise<number> {
    const informe = await this.pc.getStats();
    let total = 0;
    informe.forEach((entrada) => {
      const dato = entrada as { type?: string; kind?: string; framesDecoded?: number };
      if (dato.type === "inbound-rtp" && dato.kind === "video") {
        total += dato.framesDecoded ?? 0;
      }
    });
    return total;
  }

  /**
   * Lo que el navegador sabe de la pista, en crudo.
   *
   * Sirve para distinguir dos fallos que se parecen: que no lleguen bytes (es
   * la red) y que lleguen y no se decodifiquen (es el codec). Sin esto, las dos
   * cosas se ven igual: una pantalla en negro.
   */
  async diagnostico(): Promise<Record<string, unknown>> {
    const informe = await this.pc.getStats();
    const interesan = [
      "inbound-rtp",
      "candidate-pair",
      "transport",
      "local-candidate",
      "remote-candidate",
    ];
    const pistas: Record<string, unknown>[] = [];
    informe.forEach((entrada) => {
      const dato = entrada as unknown as Record<string, unknown>;
      if (interesan.includes(String(dato["type"]))) {
        // Se copia campo a campo: los objetos de estadisticas no sobreviven a
        // una serializacion directa.
        pistas.push({ ...dato });
      }
    });
    return {
      conexion: this.pc.connectionState,
      ice: this.pc.iceConnectionState,
      senalizacion: this.pc.signalingState,
      sctp: this.pc.sctp?.state ?? "sin sctp",
      canalControl: this.control?.readyState ?? "sin canal",
      canalEntrada: this.entrada?.readyState ?? "sin canal",
      canalPuntero: this.puntero
        ? `${this.puntero.readyState}, repite ${String(this.puntero.maxRetransmits)}`
        : "sin canal",
      candidatosEnviados: this.enviados,
      candidatosRecibidos: this.recibidos,
      pistas,
    };
  }

  /** Cierra la sesion. */
  cerrar(): void {
    this.acabada = true;
    for (const consulta of [...this.consultas.values()]) {
      consulta.mal(new Error("se perdio la conexion con el PC"));
    }
    for (const descarga of [...this.descargas]) {
      descarga.fallar(new Error("se perdio la conexion con el PC"));
    }
    clearTimeout(this.gracia);
    clearInterval(this.latido);
    clearTimeout(this.parado);
    if (this.enElServidor) {
      // Cortar el enlace sin mas ya no significa irse: hay que decirlo.
      this.sig.enviar({ type: "bye", session_id: this.enElServidor });
      this.enElServidor = null;
    }
    this.sig.cerrar();
    this.pc.close();
  }
}
