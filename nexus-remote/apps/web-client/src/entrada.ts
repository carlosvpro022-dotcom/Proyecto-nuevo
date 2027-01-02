//! Raton, dedo y teclado: de gestos del navegador a eventos del protocolo.
//
// ## Lo que se decide aqui
//
// **Nada se queda pulsado.** Un boton que baja y no sube deja el PC arrastrando
// una ventana sin que nadie lo toque. Por eso el puntero se captura (soltarlo
// fuera de la imagen tambien cuenta), una cancelacion del sistema suelta el
// boton, y las teclas especiales van como combinacion completa, que el host
// pulsa y suelta de una vez.
//
// **El texto viaja como texto.** Lo que se escribe respeta la distribucion del
// teclado de quien escribe: una ñ es una ñ aunque el PC tenga otro teclado. Solo
// las teclas que no producen texto y los atajos viajan por su nombre.
//
// **El dedo no es un raton.** Tocar es un clic donde se toca, arrastrar es
// arrastrar y mantener es el boton derecho. Separar dos dedos amplia la imagen;
// moverlos juntos desplaza el PC o, con la imagen ampliada, la vista, y al llegar
// a su borde sigue desplazando el PC.

import { Ampliacion } from "./ampliacion.js";

/** Evento de entrada tal como lo define el protocolo. */
export type Evento = Record<string, unknown>;

/** Cuanto hay que mover el dedo para que sea arrastrar y no tocar. */
const UMBRAL_DE_ARRASTRE = 10;
/** Cuanto tiene que cambiar la separacion de dos dedos para que sea ampliar. */
const UMBRAL_DE_AMPLIAR = 16;
/** Cuanto hay que mantener el dedo para el boton derecho. */
const MANTENER_MS = 500;
/** Dos toques seguidos dentro de este tiempo y esta distancia son un doble clic. */
const DOBLE_MS = 500;
const DOBLE_DISTANCIA = 30;
/** Pixeles de desplazamiento que equivalen a un clic de rueda. */
const PIXELES_POR_CLIC = 40;
/** Tope de bytes de un evento de texto en el protocolo. */
const TOPE_DE_TEXTO = 4096;

/** Lo que hay siempre en el campo de texto, para que se pueda "borrar". */
const RELLENO = " ";

const esApple = /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);

interface Punto {
  x: number;
  y: number;
}

/** Parte un texto en trozos que quepan en un evento, sin cortar un caracter. */
export function trocear(texto: string, tope = TOPE_DE_TEXTO): string[] {
  const codificador = new TextEncoder();
  const trozos: string[] = [];
  let actual = "";
  let bytes = 0;
  for (const caracter of texto) {
    const n = codificador.encode(caracter).length;
    if (bytes + n > tope) {
      trozos.push(actual);
      actual = "";
      bytes = 0;
    }
    actual += caracter;
    bytes += n;
  }
  if (actual) {
    trozos.push(actual);
  }
  return trozos;
}

/** La entrada de una sesion en marcha. */
export interface Entrada {
  soltar(): void;
  /** Amplia la imagen alrededor de lo ultimo que se toco, o del centro. */
  ampliar(factor: number): void;
  /** Vuelve a ver la pantalla entera, sin nada marcado: es otra. */
  empezar(): void;
}

/**
 * Conecta la entrada de la pagina con una sesion.
 *
 * `capa` es lo que recibe el raton y los dedos, encima del video: Safari tiene
 * gestos propios para los videos.
 */
export function conectarEntrada(
  video: HTMLVideoElement,
  capa: HTMLElement,
  cursor: HTMLElement,
  teclado: HTMLTextAreaElement,
  enviar: (evento: Evento) => void,
  alAmpliar: (veces: number) => void,
): Entrada {
  const fin = new AbortController();
  const opciones = { signal: fin.signal };
  const boton = (button: string, state: string): void =>
    enviar({ kind: "pointer_button", button, state });

  /** Rectangulo que ocupa la imagen, descontando las bandas negras. */
  const imagen = (): DOMRect | null => {
    const caja = video.getBoundingClientRect();
    if (!caja.width || !caja.height || !video.videoWidth || !video.videoHeight) {
      return null;
    }
    const escala = Math.min(caja.width / video.videoWidth, caja.height / video.videoHeight);
    const ancho = video.videoWidth * escala;
    const alto = video.videoHeight * escala;
    return new DOMRect(
      caja.left + (caja.width - ancho) / 2,
      caja.top + (caja.height - alto) / 2,
      ancho,
      alto,
    );
  };

  /** Posicion de 0 a 1 sobre la imagen, o `null` si cae en las bandas. */
  const normalizar = (evento: { clientX: number; clientY: number }, acotar: boolean): Punto | null => {
    const caja = imagen();
    if (!caja) {
      return null;
    }
    const x = (evento.clientX - caja.left) / caja.width;
    const y = (evento.clientY - caja.top) / caja.height;
    if (!acotar && (x < 0 || x > 1 || y < 0 || y > 1)) {
      return null;
    }
    return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
  };

  // Un movimiento por fotograma del navegador: mas no se ven, y los cientos por
  // segundo que da un raton solo gastarian red.
  let porEnviar: Punto | null = null;
  const vaciar = (): void => {
    if (porEnviar) {
      enviar({ kind: "pointer_move", ...porEnviar });
      porEnviar = null;
    }
  };
  const mover = (punto: Punto): void => {
    if (!porEnviar) {
      requestAnimationFrame(vaciar);
    }
    porEnviar = punto;
  };
  /** Coloca el puntero ya, antes de un clic que depende de donde este. */
  const colocar = (punto: Punto): void => {
    porEnviar = punto;
    vaciar();
  };

  // El video no lleva el cursor del PC (el host lo quita a proposito), y con el
  // dedo no hay cursor propio: sin esta marca no se sabria donde se toco.
  let marcado: Punto | null = null;
  const marcar = (punto: Punto): void => {
    marcado = punto;
    const caja = imagen();
    if (caja) {
      const marco = video.parentElement?.getBoundingClientRect();
      const y = caja.top + punto.y * caja.height;
      // Con la imagen ampliada puede quedar fuera, encima de los botones.
      const fuera = marco && (y < marco.top || y > marco.bottom);
      cursor.style.display = fuera ? "none" : "block";
      cursor.style.left = `${caja.left + punto.x * caja.width}px`;
      cursor.style.top = `${caja.top + punto.y * caja.height}px`;
    }
  };

  const ampliacion = new Ampliacion(video, () => {
    alAmpliar(ampliacion.veces);
    if (marcado) {
      marcar(marcado);
    }
  });
  // Girar el telefono cambia el hueco.
  const hueco = new ResizeObserver(() => ampliacion.aplicar());
  hueco.observe(video.parentElement ?? video);

  // --- raton y lapiz ---
  const nombres = ["left", "middle", "right"];
  const pulsados = new Set<string>();
  const soltarTodo = (): void => {
    for (const nombre of pulsados) {
      boton(nombre, "up");
    }
    pulsados.clear();
  };

  // --- dedos ---
  const dedos = new Map<number, { x: number; y: number }>();
  let inicio: { x: number; y: number; punto: Punto } | null = null;
  let mantener = 0;
  let resto: Punto = { x: 0, y: 0 };
  // El dedo no cae dos veces en el mismo punto, y Windows solo admite unos pixeles de
  // diferencia: el segundo toque se hace donde el primero.
  let ultimo: { x: number; y: number; punto: Punto; cuando: number } | null = null;
  const olvidarToque = (): void => {
    clearTimeout(mantener);
    inicio = null;
  };

  // Se mira una vez por fotograma y no con cada aviso: los dedos avisan de uno en
  // uno, y dos que bajan juntos parecerian separarse entre un aviso y el otro.
  let gesto: { x: number; y: number; separacion: number; es: "" | "ampliar" | "mover" } | null =
    null;
  let pendiente = 0;
  const pareja = (): { x: number; y: number; separacion: number } | null => {
    const [a, b] = [...dedos.values()];
    return a && b
      ? {
          x: (a.x + b.x) / 2,
          y: (a.y + b.y) / 2,
          separacion: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
        }
      : null;
  };
  const seguirGesto = (): void => {
    cancelAnimationFrame(pendiente);
    pendiente = 0;
    const ahora = pareja();
    if (!gesto || !ahora) {
      return;
    }
    const { es } = gesto;
    const dx = ahora.x - gesto.x;
    const dy = ahora.y - gesto.y;
    if (!es) {
      if (Math.abs(ahora.separacion - gesto.separacion) >= UMBRAL_DE_AMPLIAR) {
        // Se empieza a contar desde aqui: si no, la imagen daria un salto.
        gesto = { ...ahora, es: "ampliar" };
      } else if (Math.hypot(dx, dy) >= UMBRAL_DE_ARRASTRE) {
        gesto.es = "mover";
        seguirGesto();
      }
      return;
    }
    if (es === "ampliar") {
      ampliacion.ampliar(ahora.separacion / gesto.separacion, gesto.x, gesto.y);
      ampliacion.mover(dx, dy);
    } else {
      const sobra = ampliacion.activa ? ampliacion.mover(dx, dy) : { x: dx, y: dy };
      desplazar(-sobra.x, -sobra.y);
    }
    gesto = { ...ahora, es };
  };

  /** Los dedos que hay ahora, segun el navegador. */
  const contar = (evento: TouchEvent): void => {
    dedos.clear();
    for (const dedo of evento.targetTouches) {
      dedos.set(dedo.identifier, { x: dedo.clientX, y: dedo.clientY });
    }
  };
  /** Han cambiado los dedos: el gesto sigue desde donde estan los que quedan. */
  const rehacerGesto = (es: "" | "ampliar" | "mover"): void => {
    const ahora = pareja();
    gesto = ahora && { ...ahora, es };
  };

  const tocar = (evento: TouchEvent): void => {
    seguirGesto();
    contar(evento);
    const [dedo] = evento.targetTouches;
    if (dedos.size > 1 || !dedo) {
      // Entro el segundo dedo: esto es ampliar o desplazar, no tocar.
      olvidarToque();
      ultimo = null;
      soltarTodo();
      resto = { x: 0, y: 0 };
      rehacerGesto("");
      return;
    }
    const punto = normalizar(dedo, false);
    if (!punto) {
      // En las bandas negras no hay nada que tocar, pero puede llegar otro dedo.
      return;
    }
    marcar(punto);
    inicio = { x: dedo.clientX, y: dedo.clientY, punto };
    mantener = window.setTimeout(() => {
      olvidarToque();
      colocar(punto);
      boton("right", "down");
      boton("right", "up");
    }, MANTENER_MS);
  };

  const deslizar = (evento: TouchEvent): void => {
    contar(evento);
    const [dedo] = evento.targetTouches;
    if (dedos.size > 1 || !dedo) {
      pendiente ||= requestAnimationFrame(seguirGesto);
      return;
    }
    if (inicio) {
      const lejos = Math.hypot(dedo.clientX - inicio.x, dedo.clientY - inicio.y);
      if (lejos < UMBRAL_DE_ARRASTRE) {
        return;
      }
      // Se arrastra desde donde se toco, no desde donde se supero el umbral.
      colocar(inicio.punto);
      olvidarToque();
      boton("left", "down");
      pulsados.add("left");
    }
    const punto = normalizar(dedo, true);
    if (punto && pulsados.has("left")) {
      marcar(punto);
      mover(punto);
    }
  };

  const levantar = (evento: TouchEvent): void => {
    seguirGesto();
    contar(evento);
    rehacerGesto(gesto?.es ?? "");
    if (inicio) {
      const { x, y } = inicio;
      const cuando = evento.timeStamp;
      const doble =
        ultimo &&
        cuando - ultimo.cuando < DOBLE_MS &&
        Math.hypot(x - ultimo.x, y - ultimo.y) < DOBLE_DISTANCIA;
      const punto = doble && ultimo ? ultimo.punto : inicio.punto;
      // El tercero vuelve a contar desde cero.
      ultimo = doble ? null : { x, y, punto, cuando };
      olvidarToque();
      marcar(punto);
      colocar(punto);
      boton("left", "down");
      boton("left", "up");
    }
    vaciar();
    soltarTodo();
  };

  const cancelar = (evento: TouchEvent): void => {
    contar(evento);
    rehacerGesto("");
    olvidarToque();
    soltarTodo();
  };

  // Los dedos se leen de los eventos tactiles y no de los de puntero: aquellos dejan
  // decirle a Safari que el gesto es de esta pagina.
  //
  // Se escuchan en la ventana porque asi se ha visto funcionar en un iPhone de verdad.
  //
  // El primer toque, ademas, se le deja a Safari: hasta que no atiende uno suyo no le pasa
  // a la pagina los botones del mando de juego. Se sabe que lo atendio porque da `click`.
  // Con el teclado abierto no hace falta, y se lo cerraria.
  let atendida = false;
  const enLaCapa =
    (hacer: (evento: TouchEvent) => void) =>
    (evento: Event): void => {
      if (evento.target === capa) {
        const uno = (evento as TouchEvent).touches?.length < 2;
        const deSafari = !atendida && uno && document.activeElement !== teclado;
        if (!deSafari || evento.type === "touchmove") {
          evento.preventDefault();
        }
        hacer(evento as TouchEvent);
      }
    };
  // En la propia capa, y no en la ventana: Safari solo da `click` donde alguien lo escucha.
  capa.addEventListener("click", () => (atendida = true), opciones);
  document.addEventListener("visibilitychange", () => (atendida = false), opciones);
  const tactil = { ...opciones, passive: false, capture: true };
  window.addEventListener("touchstart", enLaCapa(tocar), tactil);
  window.addEventListener("touchmove", enLaCapa(deslizar), tactil);
  window.addEventListener("touchend", enLaCapa(levantar), tactil);
  window.addEventListener("touchcancel", enLaCapa(cancelar), tactil);
  // Solo existen en Safari.
  for (const nombre of ["gesturestart", "gesturechange"]) {
    window.addEventListener(nombre, enLaCapa(() => {}), tactil);
  }

  /** Acumula pixeles y envia clics de rueda enteros. Positivo es hacia abajo. */
  const desplazar = (dx: number, dy: number): void => {
    resto = { x: resto.x + dx / PIXELES_POR_CLIC, y: resto.y + dy / PIXELES_POR_CLIC };
    const x = Math.trunc(resto.x);
    const y = Math.trunc(resto.y);
    if (x || y) {
      resto = { x: resto.x - x, y: resto.y - y };
      const acotar = (n: number): number => Math.min(100, Math.max(-100, n));
      // En el protocolo, como en Windows, la rueda hacia arriba es positiva. El
      // "+ 0" evita mandar un cero negativo.
      enviar({ kind: "scroll", delta: { x: acotar(x), y: acotar(-y) + 0 } });
    }
  };

  capa.addEventListener(
    "pointerdown",
    (evento) => {
      const punto = normalizar(evento, false);
      if (!punto || evento.pointerType === "touch") {
        return;
      }
      evento.preventDefault();
      capa.setPointerCapture(evento.pointerId);
      teclado.focus({ preventScroll: true });
      const nombre = nombres[evento.button];
      if (nombre) {
        colocar(punto);
        boton(nombre, "down");
        pulsados.add(nombre);
      }
    },
    opciones,
  );
  capa.addEventListener(
    "pointermove",
    (evento) => {
      const punto = normalizar(evento, pulsados.size > 0);
      if (!punto || evento.pointerType === "touch") {
        return;
      }
      // Un segundo boton con el primero pulsado no da `pointerdown`: se ve en
      // `buttons`.
      sincronizar(evento);
      mover(punto);
    },
    opciones,
  );
  /** Pone los botones del PC como estan los del raton. */
  const sincronizar = (evento: PointerEvent): void => {
    const mascara: [string, number][] = [
      ["left", 1],
      ["right", 2],
      ["middle", 4],
    ];
    for (const [nombre, bit] of mascara) {
      const abajo = (evento.buttons & bit) !== 0;
      if (abajo !== pulsados.has(nombre) && (pulsados.size > 0 || !abajo)) {
        vaciar();
        boton(nombre, abajo ? "down" : "up");
        if (abajo) {
          pulsados.add(nombre);
        } else {
          pulsados.delete(nombre);
        }
      }
    }
  };
  capa.addEventListener(
    "pointerup",
    (evento) => {
      if (evento.pointerType !== "touch") {
        vaciar();
        soltarTodo();
      }
    },
    opciones,
  );
  capa.addEventListener(
    "pointercancel",
    (evento) => {
      if (evento.pointerType !== "touch") {
        soltarTodo();
      }
    },
    opciones,
  );
  capa.addEventListener("contextmenu", (evento) => evento.preventDefault(), opciones);
  capa.addEventListener(
    "wheel",
    (evento) => {
      evento.preventDefault();
      // Hay ratones que cuentan lineas y no pixeles; tres lineas son un clic.
      const factor = evento.deltaMode === WheelEvent.DOM_DELTA_LINE ? PIXELES_POR_CLIC / 3 : 1;
      desplazar(evento.deltaX * factor, evento.deltaY * factor);
    },
    { ...opciones, passive: false },
  );
  // Cambiar de pestana con un boton pulsado no da `pointerup`.
  window.addEventListener("blur", soltarTodo, opciones);

  // --- teclado ---
  const combinar = (evento: KeyboardEvent, code: string): void => {
    // En un teclado de Apple, Command es lo que Control en Windows: quien pulsa
    // Command+C quiere copiar, no abrir el menu Inicio.
    const ctrl = evento.ctrlKey || (esApple && evento.metaKey);
    enviar({
      kind: "chord",
      modifiers: {
        shift: evento.shiftKey,
        ctrl,
        alt: evento.altKey,
        meta: evento.metaKey && !esApple,
      },
      keys: [code],
    });
  };
  teclado.addEventListener(
    "keydown",
    (evento) => {
      // Mientras se compone un caracter (un acento, un ideograma) las teclas son
      // del metodo de entrada, no del PC.
      if (evento.isComposing || /^(Shift|Control|Alt|Meta|AltGraph|Dead)/.test(evento.key)) {
        return;
      }
      // AltGr llega como Control+Alt en Windows y escribe texto: @, €, [.
      const altgr = evento.getModifierState("AltGraph");
      const atajo = (evento.ctrlKey || evento.altKey || evento.metaKey) && !altgr;
      const texto = [...evento.key].length === 1;
      // En un Mac, Option+tecla escribe un simbolo.
      const simboloDeMac = esApple && evento.altKey && !evento.ctrlKey && !evento.metaKey;
      if (texto && (!atajo || simboloDeMac)) {
        return;
      }
      // El teclado en pantalla no dice que tecla fue: lo cuenta `beforeinput`.
      if (!evento.code || evento.key === "Unidentified") {
        return;
      }
      evento.preventDefault();
      combinar(evento, evento.code);
    },
    opciones,
  );
  const tecla = (code: string): void =>
    enviar({
      kind: "chord",
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
      keys: [code],
    });
  teclado.addEventListener(
    "beforeinput",
    (evento) => {
      if (evento.inputType === "deleteContentBackward") {
        evento.preventDefault();
        tecla("Backspace");
      } else if (evento.inputType === "insertLineBreak") {
        evento.preventDefault();
        tecla("Enter");
      }
    },
    opciones,
  );
  const escribir = (): void => {
    // Se quita solo el relleno, y no todo el espacio inicial: escribir un
    // espacio tambien es escribir.
    const { value } = teclado;
    const texto = value.startsWith(RELLENO) ? value.slice(RELLENO.length) : value;
    for (const text of trocear(texto)) {
      enviar({ kind: "text", text });
    }
    // Nunca vacio: un teclado en pantalla no avisa del borrado si no hay nada
    // que borrar.
    reponer();
  };
  const reponer = (): void => {
    teclado.value = RELLENO;
    teclado.setSelectionRange(RELLENO.length, RELLENO.length);
  };
  teclado.addEventListener(
    "input",
    (evento) => {
      if (!(evento as InputEvent).isComposing) {
        escribir();
      }
    },
    opciones,
  );
  teclado.addEventListener("compositionend", escribir, opciones);
  reponer();

  const ampliar = (factor: number): void => {
    const marco = capa.getBoundingClientRect();
    const caja = imagen();
    const dentro = (valor: number, desde: number, lado: number): number =>
      Math.min(desde + lado, Math.max(desde, valor));
    const x = caja && marcado ? caja.left + marcado.x * caja.width : marco.left + marco.width / 2;
    const y = caja && marcado ? caja.top + marcado.y * caja.height : marco.top + marco.height / 2;
    ampliacion.ampliar(
      factor,
      dentro(x, marco.left, marco.width),
      dentro(y, marco.top, marco.height),
    );
  };

  const soltar = (): void => {
    olvidarToque();
    soltarTodo();
    cancelAnimationFrame(pendiente);
    hueco.disconnect();
    marcado = null;
    ampliacion.quitar();
    cursor.style.display = "none";
    fin.abort();
  };
  const empezar = (): void => {
    olvidarToque();
    ultimo = null;
    marcado = null;
    ampliacion.quitar();
    cursor.style.display = "none";
  };
  return { soltar, ampliar, empezar };
}

