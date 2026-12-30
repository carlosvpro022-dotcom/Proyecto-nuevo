//! Ampliar la imagen del PC y moverse por ella.
//
// Solo cambia como se ve aqui: el PC no se entera. La posicion de un toque se
// calcula sobre el rectangulo de la imagen ya ampliada, asi que lo que se toca
// sigue siendo lo que se ve.

/** Lo mas que se amplia: a partir de aqui solo se ven los pixeles. */
const TOPE = 6;

export class Ampliacion {
  private zoom = 1;
  private x = 0;
  private y = 0;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly alCambiar: () => void,
  ) {}

  /** Si la imagen es mas grande de lo normal. */
  get activa(): boolean {
    return this.zoom > 1;
  }

  /** Cuantas veces mas grande se ve. */
  get veces(): number {
    return this.zoom;
  }

  /** Amplia por `factor` dejando quieto el punto de la pantalla que se indica. */
  ampliar(factor: number, clientX: number, clientY: number): void {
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
  mover(dx: number, dy: number): { x: number; y: number } {
    const { x, y } = this;
    this.x += dx;
    this.y += dy;
    this.aplicar();
    return { x: dx - (this.x - x), y: dy - (this.y - y) };
  }

  /** Vuelve al tamano normal. */
  quitar(): void {
    this.zoom = 1;
    this.aplicar();
  }

  /** Coloca la imagen sin dejar hueco entre ella y el borde. */
  aplicar(): void {
    const { width, height } = this.marco();
    const { videoWidth, videoHeight } = this.video;
    const escala = Math.min(width / videoWidth, height / videoHeight) || 0;
    this.x = this.acotar(this.x, width, videoWidth * escala);
    this.y = this.acotar(this.y, height, videoHeight * escala);
    // Cambia lo que mide el video, y no `transform`: con un video en directo, Safari
    // puede dejar sin pintar lo segundo. En un iPhone se vio el escritorio entero
    // con la pagina convencida de estar a 1,9.
    const { style } = this.video;
    style.left = this.activa ? `${this.x}px` : "";
    style.top = this.activa ? `${this.y}px` : "";
    style.width = style.height = this.activa ? `${this.zoom * 100}%` : "";
    this.alCambiar();
  }

  /** `lado` es lo que mide el hueco, e `imagen` lo que mide la imagen sin ampliar. */
  private acotar(valor: number, lado: number, imagen: number): number {
    const banda = ((lado - imagen) / 2) * this.zoom;
    const grande = imagen * this.zoom;
    if (grande <= lado) {
      return (lado - grande) / 2 - banda;
    }
    return Math.min(-banda, Math.max(lado - grande - banda, valor));
  }

  /** El hueco en el que se ve el video, que es el de su contenedor. */
  private marco(): DOMRect {
    return (this.video.parentElement ?? this.video).getBoundingClientRect();
  }
}
