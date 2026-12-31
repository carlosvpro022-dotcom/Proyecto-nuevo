import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type Config } from '../../common/config.js';

const BUCKET = 'nexus-adjuntos';

/** Almacén privado de Supabase. Cada archivo se escribe una vez y no se sobrescribe. */
@Injectable()
export class StorageClient {
  private ready: Promise<void> | undefined;

  constructor(@Inject(CONFIG) private readonly config: Config) {}

  async put(id: string, body: ReadableStream | Buffer): Promise<void> {
    this.ready ??= this.ensureBucket();
    await this.ready.catch((e: unknown) => {
      this.ready = undefined;
      throw e;
    });
    const res = await this.request('POST', `/object/${BUCKET}/${id}`, {
      body: body as BodyInit,
      headers: { 'content-type': 'application/octet-stream', 'x-upsert': 'false' },
      duplex: 'half',
    });
    // Que ya exista significa que un intento anterior llegó a guardarlo.
    if (!res.ok && !/duplicate|exist/i.test(await res.text())) throw new Error(`El almacén respondió ${res.status}`);
  }

  async get(id: string, range?: string): Promise<Response> {
    const res = await this.request('GET', `/object/${BUCKET}/${id}`, range ? { headers: { range } } : {});
    if (!res.ok) throw new Error(`El almacén respondió ${res.status}`);
    return res;
  }

  async remove(id: string): Promise<void> {
    const res = await this.request('DELETE', `/object/${BUCKET}/${id}`);
    if (!res.ok && !/not.?found/i.test(await res.text())) throw new Error(`El almacén respondió ${res.status}`);
  }

  /** Entero en memoria, para subirlo a un destino. */
  async blob(id: string, mime: string): Promise<Blob> {
    return new Blob([await (await this.get(id)).arrayBuffer()], { type: mime });
  }

  private async ensureBucket(): Promise<void> {
    const headers = { 'content-type': 'application/json' };
    const body = JSON.stringify({ id: BUCKET, name: BUCKET, public: false });
    const res = await this.request('POST', '/bucket', { headers, body });
    if (!res.ok && !/exist|duplicate/i.test(await res.text())) throw new Error(`El almacén respondió ${res.status}`);
  }

  private request(method: string, path: string, init: RequestInit & { duplex?: 'half' } = {}): Promise<Response> {
    return fetch(this.config.STORAGE_URL + path, {
      ...init,
      method,
      headers: {
        ...init.headers,
        apikey: this.config.AUTH_SECRET_KEY,
        authorization: `Bearer ${this.config.AUTH_SECRET_KEY}`,
      },
      signal: AbortSignal.timeout(120_000),
    });
  }
}
