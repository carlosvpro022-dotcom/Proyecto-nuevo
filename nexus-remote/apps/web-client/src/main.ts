//! El cliente web: una pagina que ve y controla el PC.
//
// Lo que hace, en orden: carga la identidad de este navegador, se autentica
// contra el servidor, pide sesion al PC, firma la atadura, pide la pantalla y
// la muestra. Los pasos se van escribiendo en la pagina para que, cuando algo
// falle, se vea **donde** fallo.

import { Conexion } from "./conexion.js";
import { conectarEntrada } from "./entrada.js";
import { Explorador } from "./explorador.js";
import { Mando } from "./mando.js";
import { Sonido } from "./sonido.js";
import { copiarDelPc, Fallo, pegarEnElPc } from "./portapapeles.js";
import { cargarIdentidad, huellaCorta, type Identidad } from "./identidad.js";
import { esIpad, Rechazo, Senalizacion } from "./senalizacion.js";
import type { Calidad, Host } from "./sesion.js";

/** Lo que la pagina expone para poder comprobarla desde fuera. */
interface Expuesto {
  identidad: { dispositivoId: string; clavePublicaHex: string } | null;
  pasos: string[];
  error: string | null;
  pantallaViva: boolean;
  fotogramas: () => Promise<number>;
  diagnostico: () => Promise<Record<string, unknown>>;
}

const elemento = <T extends HTMLElement>(id: string): T => {
  const encontrado = document.getElementById(id);
  if (!encontrado) {
    throw new Error(`falta el elemento ${id}`);
  }
  return encontrado as T;
};

const estado = elemento<HTMLSpanElement>("estado");
const pasos = elemento<HTMLUListElement>("pasos");
const video = elemento<HTMLVideoElement>("pantalla");
const tarjeta = elemento<HTMLDivElement>("tarjeta");
const teclado = elemento<HTMLTextAreaElement>("teclado");
const verTeclado = elemento<HTMLButtonElement>("ver-teclado");
const otraPantalla = elemento<HTMLButtonElement>("otra-pantalla");
const oir = elemento<HTMLButtonElement>("oir");
const verMenu = elemento<HTMLButtonElement>("copiar-pegar");
const menu = elemento<HTMLDivElement>("menu");
const aviso = elemento<HTMLDivElement>("aviso");
const copiarAhora = elemento<HTMLButtonElement>("copiar-ahora");
const desconectar = elemento<HTMLButtonElement>("desconectar");
const botonConectar = elemento<HTMLButtonElement>("conectar");

const expuesto: Expuesto = {
  identidad: null,
  pasos: [],
  error: null,
  pantallaViva: false,
  fotogramas: () => Promise.resolve(0),
  diagnostico: () => Promise.resolve({}),
};
(globalThis as unknown as { nexus: Expuesto }).nexus = expuesto;

function paso(texto: string, mal = false): void {
  expuesto.pasos.push(texto);
  const linea = document.createElement("li");
  linea.textContent = texto;
  if (mal) {
    linea.className = "mal";
    expuesto.error = texto;
  }
  pasos.append(linea);
  pasos.scrollTop = pasos.scrollHeight;
  estado.textContent = texto;
}

/** Guarda lo ultimo que funciono, para no teclearlo en cada visita. */
const recordar = (servidor: string, host: Host): void => {
  try {
    localStorage.setItem("nexus-calidad", calidadElegida());
    localStorage.setItem("nexus-servidor", servidor);
    localStorage.setItem("nexus-host", host.id);
    localStorage.setItem("nexus-clave-pc", host.clavePublicaHex);
  } catch {
    // Navegacion privada: no poder recordarlo no es un fallo.
  }
};

const recordado = (clave: string): string => {
  try {
    return localStorage.getItem(clave) ?? "";
  } catch {
    return "";
  }
};

/** Deja la pagina como cuando no hay sesion. */
let limpiar: (() => void) | null = null;

/** Cierra la sesion porque la pagina se va. */
let alIrse: (() => void) | null = null;
// Cambiar de aplicacion no pasa por aqui; cerrar la pestana o irse a otra
// pagina, si. Sin despedirse, el PC tardaria medio minuto en darse cuenta.
addEventListener("pagehide", () => alIrse?.());

async function conectar(identidad: Identidad, servidor: string, host: Host): Promise<void> {
  limpiar?.();
  if (!/^[0-9a-f]{64}$/.test(host.clavePublicaHex)) {
    // Sin ella no se podria saber si quien contesta es el PC, y conectarse "a
    // ver" seria ensenarle el teclado a cualquiera.
    throw new Error("falta la clave publica del PC, o no tiene 64 caracteres hexadecimales");
  }

  const nombre = nombreDelDispositivo();
  let vista: string | null = null;
  const conexion = new Conexion(identidad, servidor, host, calidadElegida(), nombre, {
    paso: (texto) => paso(texto),
    pantalla: (flujo) => {
      video.srcObject = flujo;
      video.classList.add("viva");
      document.body.classList.add("viendo");
      tarjeta.style.display = "none";
      expuesto.pantallaViva = true;
      for (const boton of [verMenu, oir, verTeclado, desconectar]) {
        boton.hidden = false;
      }
      void video.play().catch(() => {
        // Cerrar la sesion tambien interrumpe el arranque del video. Avisar de
        // eso taparia el motivo de verdad, que puede ser que el PC no era el PC.
        if (video.srcObject === flujo) {
          paso("el navegador no dejo arrancar el video", true);
        }
      });
    },
    pantallas: ({ nombre, cual, cuantas }) => {
      otraPantalla.hidden = cuantas < 2;
      otraPantalla.textContent = `${cual + 1}/${cuantas}`;
      otraPantalla.setAttribute(
        "aria-label",
        `Ver otra pantalla del PC. Ahora, la ${cual + 1} de ${cuantas}`,
      );
      if (vista !== null && vista !== nombre) {
        entrada.empezar();
      }
      vista = nombre;
    },
    sonido: (flujo) => sonido.poner(flujo),
    sinSonido: (aviso) => sonido.apagar(aviso),
    // La marca de donde se toca la pone esta pagina: sin esto parece que el cursor se
    // mueve, y los clics caen donde se quedo el de verdad.
    sinRaton: () =>
      avisar("Windows no deja mover el ratón. Suele ser un juego con antitrampas: ciérrelo en el PC."),
    sinMando: (jugador) => (jugador === null ? mando.negar() : mando.fallo(jugador)),
    volviendo: () => {
      // Se queda la ultima imagen, pero atenuada: no es lo que hay ahora en el PC.
      document.body.classList.add("volviendo");
      expuesto.pantallaViva = false;
    },
    conectado: () => {
      const volvia = document.body.classList.contains("volviendo");
      document.body.classList.remove("volviendo");
      sonido.volver();
      mando.volver();
      // Al actualizar el PC se corta la sesion, y al volver sola seguiria con la
      // pagina de antes. Se mira despues de volver, para no hacer esperar a nadie.
      if (volvia) {
        void hayOtraVersion().then((otra) => {
          if (otra && expuesto.pantallaViva) {
            recargar(servidor, host);
          }
        });
      }
    },
    fin: (motivo) => {
      limpiar?.();
      paso(motivo, true);
    },
  });

  const altavoz = elemento<HTMLAudioElement>("altavoz");
  const sonido = new Sonido(conexion, altavoz, (aviso) => {
    oir.setAttribute("aria-pressed", String(sonido.encendido));
    if (limpiar && aviso) {
      avisar(aviso);
    }
  });
  const mando = new Mando(conexion, (texto) => {
    if (limpiar) {
      avisar(texto);
    }
  });
  oir.onclick = () => {
    abrirMenu(false);
    if (sonido.encendido) {
      sonido.apagar("Sonido apagado.");
    } else {
      sonido.encender();
    }
  };
  alIrse = () => conexion.terminar("se dejo la pagina");
  expuesto.fotogramas = () => conexion.fotogramas();
  expuesto.diagnostico = () => conexion.diagnostico();
  let ampliada = 1;
  let ritmo = "";
  let vistos = 0;
  let desde = performance.now();
  // Con la pantalla quieta el PC no envia nada, asi que aqui sale casi cero.
  const contar = (): void => {
    estado.textContent = [ampliada > 1 ? `${ampliada.toFixed(1)}×` : "", ritmo]
      .filter(Boolean)
      .join(" · ");
  };
  const entrada = conectarEntrada(
    video,
    elemento("capa"),
    elemento("cursor"),
    teclado,
    (evento) => conexion.enviarEntrada(evento),
    (veces) => {
      ampliada = veces;
      if (ritmo && expuesto.pantallaViva) {
        contar();
      }
    },
  );
  const reloj = setInterval(() => {
    void conexion.fotogramas().then((total) => {
      const ahora = performance.now();
      if (limpiar && expuesto.pantallaViva && video.videoWidth) {
        const porSegundo = Math.round(((total - vistos) * 1000) / (ahora - desde));
        ritmo = `${Math.max(0, porSegundo)} fps`;
        contar();
      }
      vistos = total;
      desde = ahora;
    });
  }, ENTRE_RITMOS_MS);
  otraPantalla.onclick = () => conexion.siguientePantalla();
  elemento("pegar").onclick = () => {
    abrirMenu(false);
    void contarlo(pegarEnElPc(conexion).then(() => "Pegado en el PC."));
  };
  elemento("copiar").onclick = () => {
    abrirMenu(false);
    void contarlo(
      copiarDelPc(conexion).then((pendiente) => {
        if (pendiente === null) {
          return "Copiado. Ya puede pegarlo en este dispositivo.";
        }
        // Lo guarda solo este boton, y se olvida al quitarse el aviso.
        copiarAhora.onclick = () =>
          void contarlo(
            navigator.clipboard.writeText(pendiente).then(
              () => "Copiado. Ya puede pegarlo en este dispositivo.",
              () => {
                throw new Fallo("El navegador no dejó copiar.");
              },
            ),
          );
        return "El texto del PC ya está aquí.";
      }),
    );
  };
  const explorador = new Explorador(conexion, elemento("archivos"));
  elemento("ver-archivos").onclick = () => {
    abrirMenu(false);
    teclado.blur();
    explorador.abrir();
  };
  elemento("reducir").onclick = () => entrada.ampliar(1 / PASO_DE_AMPLIAR);
  elemento("ampliar").onclick = () => entrada.ampliar(PASO_DE_AMPLIAR);
  const limpiarEsta = (): void => {
    limpiar = null;
    alIrse = null;
    clearInterval(reloj);
    ritmo = "";
    entrada.soltar();
    mando.soltar();
    sonido.apagar();
    conexion.cerrar();
    video.srcObject = null;
    altavoz.srcObject = null;
    video.classList.remove("viva");
    document.body.classList.remove("viendo", "volviendo");
    tarjeta.style.display = "";
    botonConectar.disabled = false;
    expuesto.pantallaViva = false;
    for (const boton of [otraPantalla, verMenu, oir, verTeclado, desconectar]) {
      boton.hidden = true;
    }
    abrirMenu(false);
    explorador.cerrar();
    avisar("");
  };
  limpiar = limpiarEsta;
  try {
    await conexion.abrir();
  } catch (error) {
    // Si se pulso Desconectar, ya se limpio y se conto.
    if (limpiar === limpiarEsta) {
      limpiar();
      throw error;
    }
    return;
  }
  recordar(servidor, host);
}

/** Lo que se queda a la vista un aviso. */
const AVISO_MS = 4_000;
/** Lo mismo, si hay que pulsar algo en el. */
const AVISO_CON_BOTON_MS = 20_000;
let quitarAviso = 0;

/** Ensena un aviso corto sobre la imagen, o lo quita si no dice nada. */
function avisar(texto: string): void {
  clearTimeout(quitarAviso);
  elemento("aviso-texto").textContent = texto;
  aviso.hidden = !texto;
  if (!texto) {
    copiarAhora.onclick = null;
  }
  copiarAhora.hidden = copiarAhora.onclick === null;
  if (texto) {
    quitarAviso = setTimeout(
      () => avisar(""),
      copiarAhora.hidden ? AVISO_MS : AVISO_CON_BOTON_MS,
    );
  }
}

/** Cuenta como acabo algo que se pidio con un boton. */
async function contarlo(tarea: Promise<string>): Promise<void> {
  avisar("");
  let texto: string;
  try {
    texto = await tarea;
  } catch (error) {
    texto = error instanceof Fallo ? error.message : "No se pudo.";
  }
  // Si entretanto se desconecto, ya no viene a cuento.
  if (limpiar) {
    avisar(texto);
  }
}

function abrirMenu(abierto: boolean): void {
  menu.hidden = !abierto;
  verMenu.setAttribute("aria-expanded", String(abierto));
}

/** Lo elegido en la pagina, que se recuerda para la proxima vez. */
function calidadElegida(): Calidad {
  return elemento<HTMLSelectElement>("calidad").value === "ligera" ? "ligera" : "nitida";
}

/** Cada cuanto se cuenta a que ritmo llega la imagen. */
const ENTRE_RITMOS_MS = 2_000;

/** Cuanto amplia cada pulsacion del boton. */
const PASO_DE_AMPLIAR = 1.5;

/** Lo que dura abierta la ventana de emparejamiento en el PC. */
const PLAZO_DE_EMPAREJAMIENTO_MS = 300_000;

/** Lo que se espera antes de volver a pedirlo si se corta la conexion. */
const ESPERA_DE_REINTENTO_MS = 2_000;

/**
 * Pide al PC que autorice este dispositivo, ensenando la huella que hay que
 * comparar alli.
 *
 * Si la conexion se corta se vuelve a pedir: en un telefono pasa con solo
 * cambiar de aplicacion o de red, y la persona sigue delante del PC.
 */
async function emparejar(
  identidad: Identidad,
  servidor: string,
  host: Host,
  emparejamiento: string,
): Promise<void> {
  const aviso = elemento("emparejando");
  elemento("huella").textContent = await huellaCorta(identidad.clavePublicaHex);
  aviso.hidden = false;
  tarjeta.hidden = true;
  const limite = Date.now() + PLAZO_DE_EMPAREJAMIENTO_MS;
  try {
    for (;;) {
      let sig: Senalizacion | null = null;
      try {
        sig = await Senalizacion.abrir(servidor);
        await sig.autenticar(identidad, nombreDelDispositivo());
        paso("esperando a que lo autoricen en el PC");
        await sig.pedirEmparejamiento(host.id, emparejamiento);
        paso("este dispositivo ya esta autorizado");
        return;
      } catch (error) {
        if (error instanceof Rechazo || Date.now() > limite) {
          throw error;
        }
        paso("se corto la conexion; se vuelve a pedir");
        await new Promise((r) => setTimeout(r, ESPERA_DE_REINTENTO_MS));
      } finally {
        sig?.cerrar();
      }
    }
  } finally {
    aviso.hidden = true;
    tarjeta.hidden = false;
  }
}

desconectar.addEventListener("click", () => {
  limpiar?.();
  paso("desconectado");
});
verMenu.addEventListener("click", () => abrirMenu(menu.hidden));
// Tocar fuera lo cierra, y ese toque no llega al PC.
menu.addEventListener("click", (evento) => {
  if (evento.target === menu) {
    abrirMenu(false);
  }
});
// Sin quitarle el foco al teclado, que en el telefono se cerraria. Safari lo quita en
// `mousedown`, que llega al levantar el dedo aunque se haya parado `pointerdown`.
for (const zona of [verMenu, oir, verTeclado, menu, aviso]) {
  for (const tipo of ["pointerdown", "mousedown"]) {
    zona.addEventListener(tipo, (evento) => evento.preventDefault());
  }
}
/** Si hay un teclado en pantalla: tapa buena parte de la pagina. */
const tecladoALaVista = (): boolean =>
  document.activeElement === teclado &&
  (!window.visualViewport || window.innerHeight - window.visualViewport.height > 100);
const alternarTeclado = (conDedo: boolean): void => {
  // Con el foco puesto y sin teclado, el telefono lo cerro por su cuenta: soltar el foco
  // y volver a darlo es lo que lo abre otra vez.
  const abierto = conDedo ? tecladoALaVista() : document.activeElement === teclado;
  teclado.blur();
  if (!abierto) {
    teclado.focus({ preventScroll: true });
  }
};
// Con el dedo, al levantarlo y sin dejar que llegue el `click`: si se abriera al tocar,
// lo que Safari hace despues con la pulsacion lo cerraria.
verTeclado.addEventListener("touchend", (evento) => {
  evento.preventDefault();
  alternarTeclado(true);
});
verTeclado.addEventListener("click", () => alternarTeclado(false));

/** Un nombre que la persona reconozca en el panel del PC. */
function nombreDelDispositivo(): string {
  const ua = navigator.userAgent;
  if (esIpad()) {
    return "iPad (navegador)";
  }
  if (/iPhone/.test(ua)) {
    return "iPhone (navegador)";
  }
  return "Navegador";
}

/** Deja dicho, para despues de recargar, que se estaba conectando. */
const CONECTANDO = "nexus-conectando";

/**
 * Si el PC sirve ya otra version de esta pagina.
 *
 * Una pestana puede llevar dias abierta: Safari la conserva al cambiar de
 * aplicacion, y seguiria sin las correcciones hasta que alguien la recargase.
 */
async function hayOtraVersion(): Promise<boolean> {
  try {
    const pagina = await fetch(location.pathname, {
      cache: "no-store",
      signal: AbortSignal.timeout(3_000),
    });
    const programa = new URL(import.meta.url).pathname.split("/").pop() ?? "";
    return pagina.ok && !(await pagina.text()).includes(programa);
  } catch {
    // Sin respuesta no se sabe, y conectar dira mejor que pasa.
    return false;
  }
}

/** Pasa a la version nueva de la pagina, y sigue conectando. */
function recargar(servidor: string, host: Host): void {
  paso("hay una version nueva de esta pagina; se recarga");
  recordar(servidor, host);
  sessionStorage.setItem(CONECTANDO, "si");
  location.reload();
}

async function arrancar(): Promise<void> {
  if (!window.isSecureContext) {
    paso("esta pagina necesita HTTPS: sin contexto seguro no hay claves ni WebRTC", true);
    return;
  }

  const identidad = await cargarIdentidad();
  expuesto.identidad = {
    dispositivoId: identidad.dispositivoId,
    clavePublicaHex: identidad.clavePublicaHex,
  };
  elemento("id").textContent = identidad.dispositivoId;
  elemento("clave").textContent = identidad.clavePublicaHex;
  paso("identidad lista");

  const campoServidor = elemento<HTMLInputElement>("servidor");
  const campoHost = elemento<HTMLInputElement>("host");
  const campoClave = elemento<HTMLInputElement>("clave-pc");
  const campoCalidad = elemento<HTMLSelectElement>("calidad");
  if (recordado("nexus-calidad") === "ligera") {
    campoCalidad.value = "ligera";
  }
  // Detras de la almohadilla y no de la interrogacion: esa parte de la
  // direccion el navegador no se la manda a nadie, asi que no queda en los
  // registros del servidor que sirve la pagina.
  const parametros = new URLSearchParams(location.hash.slice(1));
  campoServidor.value = parametros.get("servidor") ?? recordado("nexus-servidor");
  campoHost.value = parametros.get("host") ?? recordado("nexus-host");
  campoClave.value = parametros.get("clave") ?? recordado("nexus-clave-pc");

  let recienCargada = true;
  const intentar = async (emparejamiento: string | null = null): Promise<void> => {
    const servidor = campoServidor.value.trim();
    const host: Host = {
      id: campoHost.value.trim(),
      clavePublicaHex: campoClave.value.replace(/\s/g, "").toLowerCase(),
    };
    // El servidor admite una conexion por dispositivo: pulsar otra vez mientras
    // el PC decide anularia la peticion que ya esta viendo.
    botonConectar.disabled = true;
    try {
      if (emparejamiento) {
        await emparejar(identidad, servidor, host, emparejamiento);
        recordar(servidor, host);
        // El enlace ya cumplio: si se queda en la direccion, recargar la pagina
        // volveria a pedir permiso.
        history.replaceState(null, "", location.pathname + location.search);
      } else if (!recienCargada && (await hayOtraVersion())) {
        recargar(servidor, host);
        return;
      }
      await conectar(identidad, servidor, host);
    } catch (error) {
      paso(`fallo: ${error instanceof Error ? error.message : String(error)}`, true);
    } finally {
      botonConectar.disabled = limpiar !== null;
    }
  };
  botonConectar.addEventListener("click", () => void intentar());

  // Recien cargada no se vuelve a mirar: si el servidor diera siempre otra cosa,
  // se quedaria recargando.
  const seguir = sessionStorage.getItem(CONECTANDO) !== null;
  sessionStorage.removeItem(CONECTANDO);
  if ((seguir || parametros.has("servidor")) && campoHost.value) {
    await intentar(parametros.get("emparejar"));
  }
  recienCargada = false;
}

// Abrir otro enlace del PC con la pagina ya abierta solo cambia lo de detras de
// la almohadilla, y el navegador no recarga por eso.
addEventListener("hashchange", () => location.reload());

void arrancar().catch((error: unknown) => {
  paso(`no se pudo arrancar: ${error instanceof Error ? error.message : String(error)}`, true);
});
