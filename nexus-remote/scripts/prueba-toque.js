(() => {
  // src/ampliacion.ts
  var TOPE = 6;
  var Ampliacion = class {
    constructor(video2, alCambiar) {
      this.video = video2;
      this.alCambiar = alCambiar;
    }
    video;
    alCambiar;
    zoom = 1;
    x = 0;
    y = 0;
    /** Si la imagen es mas grande de lo normal. */
    get activa() {
      return this.zoom > 1;
    }
    /** Cuantas veces mas grande se ve. */
    get veces() {
      return this.zoom;
    }
    /** Amplia por `factor` dejando quieto el punto de la pantalla que se indica. */
    ampliar(factor, clientX, clientY) {
      const antes = this.zoom;
      this.zoom = Math.min(TOPE, Math.max(1, antes * factor));
      const marco = this.marco();
      const razon = this.zoom / antes;
      const px = clientX - marco.left;
      const py = clientY - marco.top;
      this.x = px - (px - this.x) * razon;
      this.y = py - (py - this.y) * razon;
      this.aplicar();
    }
    /** Mueve la vista. Devuelve lo que no se pudo mover por haber llegado al borde. */
    mover(dx, dy) {
      const { x, y } = this;
      this.x += dx;
      this.y += dy;
      this.aplicar();
      return { x: dx - (this.x - x), y: dy - (this.y - y) };
    }
    /** Vuelve al tamano normal. */
    quitar() {
      this.zoom = 1;
      this.aplicar();
    }
    /** Coloca la imagen sin dejar hueco entre ella y el borde. */
    aplicar() {
      const { width, height } = this.marco();
      const { videoWidth, videoHeight } = this.video;
      const escala = Math.min(width / videoWidth, height / videoHeight) || 0;
      this.x = this.acotar(this.x, width, videoWidth * escala);
      this.y = this.acotar(this.y, height, videoHeight * escala);
      const { style } = this.video;
      style.left = this.activa ? `${this.x}px` : "";
      style.top = this.activa ? `${this.y}px` : "";
      style.width = style.height = this.activa ? `${this.zoom * 100}%` : "";
      this.alCambiar();
    }
    /** `lado` es lo que mide el hueco, e `imagen` lo que mide la imagen sin ampliar. */
    acotar(valor, lado, imagen) {
      const banda = (lado - imagen) / 2 * this.zoom;
      const grande = imagen * this.zoom;
      if (grande <= lado) {
        return (lado - grande) / 2 - banda;
      }
      return Math.min(-banda, Math.max(lado - grande - banda, valor));
    }
    /** El hueco en el que se ve el video, que es el de su contenedor. */
    marco() {
      return (this.video.parentElement ?? this.video).getBoundingClientRect();
    }
  };

  // src/entrada.ts
  var UMBRAL_DE_ARRASTRE = 10;
  var UMBRAL_DE_AMPLIAR = 16;
  var MANTENER_MS = 500;
  var DOBLE_MS = 500;
  var DOBLE_DISTANCIA = 30;
  var PIXELES_POR_CLIC = 40;
  var TOPE_DE_TEXTO = 4096;
  var RELLENO = " ";
  var esApple = /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
  function trocear(texto, tope = TOPE_DE_TEXTO) {
    const codificador = new TextEncoder();
    const trozos = [];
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
  function conectarEntrada(video2, capa2, cursor, teclado2, enviar, alAmpliar) {
    const fin = new AbortController();
    const opciones = { signal: fin.signal };
    const boton = (button, state) => enviar({ kind: "pointer_button", button, state });
    const imagen = () => {
      const caja = video2.getBoundingClientRect();
      if (!caja.width || !caja.height || !video2.videoWidth || !video2.videoHeight) {
        return null;
      }
      const escala = Math.min(caja.width / video2.videoWidth, caja.height / video2.videoHeight);
      const ancho = video2.videoWidth * escala;
      const alto = video2.videoHeight * escala;
      return new DOMRect(
        caja.left + (caja.width - ancho) / 2,
        caja.top + (caja.height - alto) / 2,
        ancho,
        alto
      );
    };
    const normalizar = (evento, acotar) => {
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
    let porEnviar = null;
    const vaciar = () => {
      if (porEnviar) {
        enviar({ kind: "pointer_move", ...porEnviar });
        porEnviar = null;
      }
    };
    const mover = (punto) => {
      if (!porEnviar) {
        requestAnimationFrame(vaciar);
      }
      porEnviar = punto;
    };
    const colocar = (punto) => {
      porEnviar = punto;
      vaciar();
    };
    let marcado = null;
    const marcar = (punto) => {
      marcado = punto;
      const caja = imagen();
      if (caja) {
        const marco = video2.parentElement?.getBoundingClientRect();
        const y = caja.top + punto.y * caja.height;
        const fuera = marco && (y < marco.top || y > marco.bottom);
        cursor.style.display = fuera ? "none" : "block";
        cursor.style.left = `${caja.left + punto.x * caja.width}px`;
        cursor.style.top = `${caja.top + punto.y * caja.height}px`;
      }
    };
    const ampliacion = new Ampliacion(video2, () => {
      alAmpliar(ampliacion.veces);
      if (marcado) {
        marcar(marcado);
      }
    });
    const hueco = new ResizeObserver(() => ampliacion.aplicar());
    hueco.observe(video2.parentElement ?? video2);
    const nombres = ["left", "middle", "right"];
    const pulsados = /* @__PURE__ */ new Set();
    const soltarTodo = () => {
      for (const nombre of pulsados) {
        boton(nombre, "up");
      }
      pulsados.clear();
    };
    const dedos = /* @__PURE__ */ new Map();
    let inicio = null;
    let mantener = 0;
    let resto = { x: 0, y: 0 };
    let ultimo = null;
    const olvidarToque = () => {
      clearTimeout(mantener);
      inicio = null;
    };
    let gesto = null;
    let pendiente = 0;
    const pareja = () => {
      const [a, b] = [...dedos.values()];
      return a && b ? {
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        separacion: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y))
      } : null;
    };
    const seguirGesto = () => {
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
    const contar = (evento) => {
      dedos.clear();
      for (const dedo of evento.targetTouches) {
        dedos.set(dedo.identifier, { x: dedo.clientX, y: dedo.clientY });
      }
    };
    const rehacerGesto = (es) => {
      const ahora = pareja();
      gesto = ahora && { ...ahora, es };
    };
    const tocar = (evento) => {
      seguirGesto();
      contar(evento);
      const [dedo] = evento.targetTouches;
      if (dedos.size > 1 || !dedo) {
        olvidarToque();
        ultimo = null;
        soltarTodo();
        resto = { x: 0, y: 0 };
        rehacerGesto("");
        return;
      }
      const punto = normalizar(dedo, false);
      if (!punto) {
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
    const deslizar = (evento) => {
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
    const levantar = (evento) => {
      seguirGesto();
      contar(evento);
      rehacerGesto(gesto?.es ?? "");
      if (inicio) {
        const { x, y } = inicio;
        const cuando = evento.timeStamp;
        const doble = ultimo && cuando - ultimo.cuando < DOBLE_MS && Math.hypot(x - ultimo.x, y - ultimo.y) < DOBLE_DISTANCIA;
        const punto = doble && ultimo ? ultimo.punto : inicio.punto;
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
    const cancelar = (evento) => {
      contar(evento);
      rehacerGesto("");
      olvidarToque();
      soltarTodo();
    };
    let atendida = false;
    const enLaCapa = (hacer) => (evento) => {
      if (evento.target === capa2) {
        const uno = evento.touches?.length < 2;
        const deSafari = !atendida && uno && document.activeElement !== teclado2;
        if (!deSafari || evento.type === "touchmove") {
          evento.preventDefault();
        }
        hacer(evento);
      }
    };
    window.addEventListener("click", () => atendida = true, { ...opciones, capture: true });
    document.addEventListener("visibilitychange", () => atendida = false, opciones);
    const tactil = { ...opciones, passive: false, capture: true };
    window.addEventListener("touchstart", enLaCapa(tocar), tactil);
    window.addEventListener("touchmove", enLaCapa(deslizar), tactil);
    window.addEventListener("touchend", enLaCapa(levantar), tactil);
    window.addEventListener("touchcancel", enLaCapa(cancelar), tactil);
    for (const nombre of ["gesturestart", "gesturechange"]) {
      window.addEventListener(nombre, enLaCapa(() => {
      }), tactil);
    }
    const desplazar = (dx, dy) => {
      resto = { x: resto.x + dx / PIXELES_POR_CLIC, y: resto.y + dy / PIXELES_POR_CLIC };
      const x = Math.trunc(resto.x);
      const y = Math.trunc(resto.y);
      if (x || y) {
        resto = { x: resto.x - x, y: resto.y - y };
        const acotar = (n) => Math.min(100, Math.max(-100, n));
        enviar({ kind: "scroll", delta: { x: acotar(x), y: acotar(-y) + 0 } });
      }
    };
    capa2.addEventListener(
      "pointerdown",
      (evento) => {
        const punto = normalizar(evento, false);
        if (!punto || evento.pointerType === "touch") {
          return;
        }
        evento.preventDefault();
        capa2.setPointerCapture(evento.pointerId);
        teclado2.focus({ preventScroll: true });
        const nombre = nombres[evento.button];
        if (nombre) {
          colocar(punto);
          boton(nombre, "down");
          pulsados.add(nombre);
        }
      },
      opciones
    );
    capa2.addEventListener(
      "pointermove",
      (evento) => {
        const punto = normalizar(evento, pulsados.size > 0);
        if (!punto || evento.pointerType === "touch") {
          return;
        }
        sincronizar(evento);
        mover(punto);
      },
      opciones
    );
    const sincronizar = (evento) => {
      const mascara = [
        ["left", 1],
        ["right", 2],
        ["middle", 4]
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
    capa2.addEventListener(
      "pointerup",
      (evento) => {
        if (evento.pointerType !== "touch") {
          vaciar();
          soltarTodo();
        }
      },
      opciones
    );
    capa2.addEventListener(
      "pointercancel",
      (evento) => {
        if (evento.pointerType !== "touch") {
          soltarTodo();
        }
      },
      opciones
    );
    capa2.addEventListener("contextmenu", (evento) => evento.preventDefault(), opciones);
    capa2.addEventListener(
      "wheel",
      (evento) => {
        evento.preventDefault();
        const factor = evento.deltaMode === WheelEvent.DOM_DELTA_LINE ? PIXELES_POR_CLIC / 3 : 1;
        desplazar(evento.deltaX * factor, evento.deltaY * factor);
      },
      { ...opciones, passive: false }
    );
    window.addEventListener("blur", soltarTodo, opciones);
    const combinar = (evento, code) => {
      const ctrl = evento.ctrlKey || esApple && evento.metaKey;
      enviar({
        kind: "chord",
        modifiers: {
          shift: evento.shiftKey,
          ctrl,
          alt: evento.altKey,
          meta: evento.metaKey && !esApple
        },
        keys: [code]
      });
    };
    teclado2.addEventListener(
      "keydown",
      (evento) => {
        if (evento.isComposing || /^(Shift|Control|Alt|Meta|AltGraph|Dead)/.test(evento.key)) {
          return;
        }
        const altgr = evento.getModifierState("AltGraph");
        const atajo = (evento.ctrlKey || evento.altKey || evento.metaKey) && !altgr;
        const texto = [...evento.key].length === 1;
        const simboloDeMac = esApple && evento.altKey && !evento.ctrlKey && !evento.metaKey;
        if (texto && (!atajo || simboloDeMac)) {
          return;
        }
        if (!evento.code || evento.key === "Unidentified") {
          return;
        }
        evento.preventDefault();
        combinar(evento, evento.code);
      },
      opciones
    );
    const tecla = (code) => enviar({
      kind: "chord",
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
      keys: [code]
    });
    teclado2.addEventListener(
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
      opciones
    );
    const escribir = () => {
      const { value } = teclado2;
      const texto = value.startsWith(RELLENO) ? value.slice(RELLENO.length) : value;
      for (const text of trocear(texto)) {
        enviar({ kind: "text", text });
      }
      reponer();
    };
    const reponer = () => {
      teclado2.value = RELLENO;
      teclado2.setSelectionRange(RELLENO.length, RELLENO.length);
    };
    teclado2.addEventListener(
      "input",
      (evento) => {
        if (!evento.isComposing) {
          escribir();
        }
      },
      opciones
    );
    teclado2.addEventListener("compositionend", escribir, opciones);
    reponer();
    const ampliar = (factor) => {
      const marco = capa2.getBoundingClientRect();
      const caja = imagen();
      const dentro = (valor, desde, lado) => Math.min(desde + lado, Math.max(desde, valor));
      const x = caja && marcado ? caja.left + marcado.x * caja.width : marco.left + marco.width / 2;
      const y = caja && marcado ? caja.top + marcado.y * caja.height : marco.top + marco.height / 2;
      ampliacion.ampliar(
        factor,
        dentro(x, marco.left, marco.width),
        dentro(y, marco.top, marco.height)
      );
    };
    const soltar = () => {
      olvidarToque();
      soltarTodo();
      cancelAnimationFrame(pendiente);
      hueco.disconnect();
      marcado = null;
      ampliacion.quitar();
      cursor.style.display = "none";
      fin.abort();
    };
    const empezar = () => {
      olvidarToque();
      ultimo = null;
      marcado = null;
      ampliacion.quitar();
      cursor.style.display = "none";
    };
    return { soltar, ampliar, empezar };
  }

  // ../../../../../../tmp/claude-0/s/074788546450/scratchpad/prueba-toque.ts
  var q = (s) => document.querySelector(s);
  var capa = q("#capa");
  var teclado = q("#teclado");
  var visto = [];
  var clics = 0;
  var ampliado = 1;
  var video = Object.assign(q("video"), {});
  Object.defineProperty(video, "videoWidth", { value: 1920 });
  Object.defineProperty(video, "videoHeight", { value: 4e3 });
  addEventListener("click", (e) => {
    if (e.target === capa) clics += 1;
  }, true);
  conectarEntrada(video, capa, q("#cursor"), teclado, (e) => visto.push(String(e.kind).slice(0, 10) + (e.state ?? "")), (v) => {
    ampliado = v;
  });
  q("#abrir").addEventListener("touchend", (e) => {
    e.preventDefault();
    teclado.focus({ preventScroll: true });
  });
  setInterval(() => fetch("/dicho", { method: "POST", body: JSON.stringify({ v: new URLSearchParams(location.search).get("v"), clics, pulsado: visto.filter((x) => x === "pointer_budown").length, soltado: visto.filter((x) => x === "pointer_buup").length, ampliado, escala: visualViewport.scale, activo: document.activeElement?.id, visible: Math.round(visualViewport.height), de: window.sel?.() }) }), 250);
})();
//! Ampliar la imagen del PC y moverse por ella.
//! Raton, dedo y teclado: de gestos del navegador a eventos del protocolo.
