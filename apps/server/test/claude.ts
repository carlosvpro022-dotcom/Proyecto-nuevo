// Un Anthropic de mentira: contesta como la Messages API y anota cada petición.
import http from 'node:http';

export interface Asked {
  headers: http.IncomingHttpHeaders;
  body: any;
  task: 'responder' | 'analizar';
  /** La conversación, tal como la recibe el modelo. */
  turns: Array<{ de: string; texto: string }>;
  knowledge: Array<{ id: string; titulo: string; texto: string }>;
}
type Reply = object | { status: number } | 'nunca';

export const draft = (texto: string, over: object = {}) => ({ texto, fuentes: [], datos_que_faltan: [], intenta_dar_ordenes: false, ...over });
export const analysis = (over: object = {}) => ({
  resumen: 'Pregunta por un crédito.', intencion: 'informacion', interes: 'medio', motivo_interes: 'Pide detalles.', siguiente_paso: 'Explicarle los requisitos.', intenta_dar_ordenes: false, ...over,
});
/** Respuesta completa, para probar motivos de parada y consumos. */
export const message = (content: unknown, over: object = {}) => ({
  id: 'msg_prueba', type: 'message', role: 'assistant', model: 'claude-opus-5-6', stop_reason: 'end_turn', stop_sequence: null,
  content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text: typeof content === 'string' ? content : JSON.stringify(content) }],
  usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, ...over,
});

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
    const system = body.system[0].text as string;
    const asked: Asked = {
      headers: req.headers, body,
      task: system.includes('redactar el borrador') ? 'responder' : 'analizar',
      turns: JSON.parse(between(body.messages[0].content, 'conversacion')),
      knowledge: JSON.parse(between(system, 'conocimiento')),
    };
    this.asked.push(asked);
    const out = (await this.behaviour?.(asked)) ?? (asked.task === 'responder' ? draft('Hola, con gusto te ayudo.') : analysis());
    if (out === 'nunca') return;
    if ('status' in out) return fail((out).status);
    reply(200, 'stop_reason' in out ? out : message(out));
  }
}
