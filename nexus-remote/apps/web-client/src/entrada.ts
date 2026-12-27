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
// arrastrar, mantener es el boton derecho y dos dedos desplazan.

/** Evento de entrada tal como lo define el protocolo. */
export type Evento = Record<string, unknown>;

/** Cuanto hay que mover el dedo para que sea arrastrar y no tocar. */
const UMBRAL_DE_ARRASTRE = 10;
/** Cuanto hay que mantener el dedo para el boton derecho. */
const MANTENER_MS = 500;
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

/** Conecta la entrada de la pagina con una sesion. Devuelve como soltarla. */
export function conectarEntrada(
  video: HTMLVideoElement,
  cursor: HTMLElement,
  teclado: HTMLTextAreaElement,
  enviar: (evento: Evento) => void,
): () => void {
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
  const normalizar = (evento: PointerEvent, acotar: boolean): Punto | null => {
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

  // Un movimiento por fotograma del navegador. El canal es fiable y ordenado:
  // mandar los cientos por segundo que da un raton haria cola, y el puntero del
  // PC iria por detras de la mano.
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
  const marcar = (punto: Punto): void => {
    const caja = imagen();
    if (caja) {
      cursor.style.display = "block";
      cursor.style.left = `${caja.left + punto.x * caja.width}px`;
      cursor.style.top = `${caja.top + punto.y * caja.height}px`;
    }
  };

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
  const olvidarToque = (): void => {
    clearTimeout(mantener);
    inicio = null;
  };

  const tocar = (evento: PointerEvent, punto: Punto): void => {
    dedos.set(evento.pointerId, { x: evento.clientX, y: evento.clientY });
    if (dedos.size > 1) {
      // Entro el segundo dedo: esto es desplazar, no tocar.
      olvidarToque();
      soltarTodo();
      resto = { x: 0, y: 0 };
      return;
    }
    marcar(punto);
    inicio = { x: evento.clientX, y: evento.clientY, punto };
    mantener = window.setTimeout(() => {
      olvidarToque();
      colocar(punto);
      boton("right", "down");
      boton("right", "up");
    }, MANTENER_MS);
  };

  const deslizar = (evento: PointerEvent, punto: Punto): void => {
    const antes = dedos.get(evento.pointerId);
    if (!antes) {
      return;
    }
    dedos.set(evento.pointerId, { x: evento.clientX, y: evento.clientY });
    if (dedos.size > 1) {
      // Repartido entre los dedos: dos que bajan juntos avisan los dos.
      desplazar(
        (antes.x - evento.clientX) / dedos.size,
        (antes.y - evento.clientY) / dedos.size,
      );
      return;
    }
    if (inicio) {
      const lejos = Math.hypot(evento.clientX - inicio.x, evento.clientY - inicio.y);
      if (lejos < UMBRAL_DE_ARRASTRE) {
        return;
      }
      // Se arrastra desde donde se toco, no desde donde se supero el umbral.
      colocar(inicio.punto);
      olvidarToque();
      boton("left", "down");
      pulsados.add("left");
    }
    if (pulsados.has("left")) {
      marcar(punto);
      mover(punto);
    }
  };

  const levantar = (evento: PointerEvent): void => {
    dedos.delete(evento.pointerId);
    if (inicio) {
      const { punto } = inicio;
      olvidarToque();
      colocar(punto);
      boton("left", "down");
      boton("left", "up");
    }
  };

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

  video.addEventListener(
    "pointerdown",
    (evento) => {
      const punto = normalizar(evento, false);
      if (!punto) {
        return;
      }
      evento.preventDefault();
      video.setPointerCapture(evento.pointerId);
      if (evento.pointerType === "touch") {
        tocar(evento, punto);
        return;
      }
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
  video.addEventListener(
    "pointermove",
    (evento) => {
      const punto = normalizar(evento, pulsados.size > 0 || dedos.size > 0);
      if (!punto) {
        return;
      }
      if (evento.pointerType === "touch") {
        deslizar(evento, punto);
      } else {
        // Un segundo boton con el primero pulsado no da `pointerdown`: se ve
        // en `buttons`.
        sincronizar(evento);
        mover(punto);
      }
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
  video.addEventListener(
    "pointerup",
    (evento) => {
      if (evento.pointerType === "touch") {
        levantar(evento);
      }
      vaciar();
      soltarTodo();
    },
    opciones,
  );
  video.addEventListener(
    "pointercancel",
    (evento) => {
      dedos.delete(evento.pointerId);
      olvidarToque();
      soltarTodo();
    },
    opciones,
  );
  video.addEventListener("contextmenu", (evento) => evento.preventDefault(), opciones);
  video.addEventListener(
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

  return () => {
    olvidarToque();
    soltarTodo();
    cursor.style.display = "none";
    fin.abort();
  };
}

