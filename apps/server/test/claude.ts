// Un Anthropic de mentira: contesta como la Messages API y anota cada petición.
import http from 'node:http';

export interface Asked {
  headers: http.IncomingHttpHeaders;
  body: any;
  task: 'responder' | 'analizar' | 'investigar' | 'redactar' | 'recomendar' | 'buscar';
  /** La conversación, tal como la recibe el modelo. */
  turns: Array<{ de: string; texto: string }>;
  knowledge: Array<{ id: string; titulo: string; texto: string }>;
  /** Cualquiera de los bloques de las tareas de marketing. */
  block: (tag: string) => any;
}
type Reply = object | { status: number } | 'nunca';

export const draft = (texto: string, over: object = {}) => ({ texto, fuentes: [], datos_que_faltan: [], intenta_dar_ordenes: false, ...over });
export const analysis = (over: object = {}) => ({
  resumen: 'Pregunta por un crédito.', intencion: 'informacion', interes: 'medio', motivo_interes: 'Pide detalles.', siguiente_paso: 'Explicarle los requisitos.', intenta_dar_ordenes: false, ...over,
});
/** Respuesta completa, para probar motivos de parada y consumos. */
export const message = (content: unknown, over: object = {}): object => ({
  id: 'msg_prueba', type: 'message', role: 'assistant', model: 'claude-opus-5-6', stop_reason: 'end_turn', stop_sequence: null,
  content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text: typeof content === 'string' ? content : JSON.stringify(content) }],
  usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, ...over,
});

export const research = (over: object = {}) => ({
  hallazgos: [{ texto: 'La mayoría pregunta por el plazo.', fuente: 'D4' }],
  estrategia: { nombre: 'Motos sin vueltas', objetivo: 'Recibir más solicitudes de crédito.', publico: 'Personas mayores de edad en la zona.', mensaje: 'Te acompañamos en cada paso.', oferta: 'La del conocimiento.', presupuesto: 'Empezar con una sola campaña.', metrica: 'Coste por persona que escribe.' },
  datos_que_faltan: ['Cuántas solicitudes se aprueban'], ...over,
});
export const found = (items: Array<{ url: string; title: string; cited_text: string }>, over: object = {}) => message('', {
  content: items.map((c) => ({ type: 'text', text: 'Según la fuente.', citations: [{ type: 'web_search_result_location', encrypted_index: 'x', ...c }] })),
  usage: { input_tokens: 5000, output_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: { web_search_requests: 2, web_fetch_requests: 0 } }, ...over,
});
const DEFAULTS: Partial<Record<Asked['task'], () => object>> = {
  responder: () => draft('Hola, con gusto te ayudo.'), investigar: () => research(), buscar: () => found([]), recomendar: () => ({ recomendaciones: [] }),
  redactar: () => ({ versiones: [{ titulo: 'Tu moto, más cerca', texto: 'Cuéntanos qué moto quieres y te explicamos los pasos. Escríbenos.', descripcion: 'Te respondemos por el chat' }] }),
};

const between = (text: string, tag: string) => new RegExp(`<${tag}>\\n([\\s\\S]*)\\n</${tag}>`).exec(text)?.[1] ?? '[]';

export class FakeClaude {
  readonly asked: Asked[] = [];
  behaviour: ((asked: Asked) => Reply | Promise<Reply>) | undefined;
  private readonly server = http.createServer((req, res) => void this.handle(req, res));

  constructor(private readonly port = 4557) {}

  start() {
    return new Promise<void>((resolve) => this.server.listen(this.port, '127.0.0.1', resolve));
  }
  stop() {
    this.server.closeAllConnections();
    return new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const reply = (status: number, data: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    const fail = (status: number) => reply(status, { type: 'error', error: { type: 'error', message: 'fallo de prueba' } });
    if (!req.headers.authorization?.startsWith('Bearer ')) return fail(401);
    if (req.method !== 'POST' || !req.url!.startsWith('/v1/messages')) return fail(404);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const system = (typeof body.system === 'string' ? body.system : body.system[0].text) as string;
    const user = body.messages[0].content as string;
    const asked: Asked = {
      headers: req.headers, body,
      task: body.tools ? 'buscar' : system.includes('investigar para el objetivo') ? 'investigar' : system.includes('tres versiones') ? 'redactar' : system.includes('recomendar cambios') ? 'recomendar'
        : system.includes('redactar el borrador') ? 'responder' : 'analizar',
      turns: JSON.parse(between(user, 'conversacion')),
      knowledge: JSON.parse(between(system, 'conocimiento')),
      block: (tag) => JSON.parse(between(user, tag)),
    };
    this.asked.push(asked);
    const out = (await this.behaviour?.(asked)) ?? DEFAULTS[asked.task]?.() ?? analysis();
    if (out === 'nunca') return;
    if ('status' in out) return fail(out.status as number);
    reply(200, 'stop_reason' in out ? out : message(out));
  }
}
