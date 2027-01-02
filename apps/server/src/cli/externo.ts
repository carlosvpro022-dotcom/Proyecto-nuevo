import fs, { openAsBlob } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AwsClient } from 'aws4fetch';

export const DONE = /^copia-\d{8}T\d{6}Z$/;
/** La última copia de cada uno de los `keep` días más recientes: así reintentar no echa a las de otros días. */
export function toKeep(copies: string[], keep: number): Set<string> {
  const days = new Map(copies.filter((c) => DONE.test(c)).sort().map((c) => [c.slice(0, 14), c]));
  return new Set([...days.values()].slice(-keep));
}
const KEY = /^(copia-\d{8}T\d{6}Z)\/((?:archivos\/)?[\w-]+)$/;
/** Se sube lo último: una copia sin él está a medias y no cuenta. */
const LAST = 'indice';

/** Almacén de fuera para las copias, con el protocolo S3 que usa Cloudflare R2. Solo recibe archivos ya cifrados. */
export class External {
  private readonly client: AwsClient;

  /** `url` incluye el nombre del almacén: https://CUENTA.r2.cloudflarestorage.com/nexus-copias */
  constructor(private readonly url: string, accessKeyId: string, secretAccessKey: string, region: string) {
    this.client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region, retries: 4 });
  }

  private async call(what: string, url: string, init: RequestInit = {}): Promise<Response> {
    const res = await this.client.fetch(url, { ...init, signal: AbortSignal.timeout(30 * 60_000) }).catch((e: Error) => {
      throw new Error(`El almacén externo no contesta al ${what}: ${(e.cause as Error | undefined)?.message ?? e.message}`);
    });
    if (!res.ok) throw new Error(`El almacén externo respondió ${res.status} al ${what}: ${/<Code>([^<]+)/.exec(await res.text())?.[1] ?? 'sin motivo'}`);
    return res;
  }

  private async list(prefix = ''): Promise<Array<{ copy: string; file: string; key: string; size: number }>> {
    const found = [];
    let token: string | undefined;
    do {
      const query = new URLSearchParams({ 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) });
      const xml = await (await this.call('listar', `${this.url}?${query}`)).text();
      for (const [, item] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = /<Key>([^<]+)/.exec(item!)?.[1] ?? '';
        const parts = KEY.exec(key);
        // Lo que no es una copia nuestra ni se mira ni se borra.
        if (parts) found.push({ copy: parts[1]!, file: parts[2]!, key, size: Number(/<Size>(\d+)/.exec(item!)?.[1]) });
      }
      token = /<NextContinuationToken>([^<]+)/.exec(xml)?.[1];
    } while (token);
    return found;
  }

  /** Nombres de las copias completas, de la más antigua a la más reciente. */
  async copies(): Promise<string[]> {
    return (await this.list()).filter((o) => o.file === LAST).map((o) => o.copy).sort();
  }

  async upload(folder: string): Promise<void> {
    const name = path.basename(folder);
    const entries = await readdir(folder, { recursive: true, withFileTypes: true });
    const files = entries.filter((f) => f.isFile()).map((f) => path.relative(folder, path.join(f.parentPath, f.name)).split(path.sep).join('/'));
    const send = async (file: string) => {
      await (await this.call(`guardar ${file}`, `${this.url}/${name}/${file}`, { method: 'PUT', body: await openAsBlob(path.join(folder, file)) })).arrayBuffer();
    };
    for (const file of files.filter((f) => f !== LAST)) await send(file);
    const there = new Map((await this.list(`${name}/`)).map((o) => [o.file, o.size]));
    for (const file of files.filter((f) => f !== LAST)) {
      if (there.get(file) !== (await stat(path.join(folder, file))).size) throw new Error(`El archivo ${file} no llegó entero al almacén externo`);
    }
    await send(LAST);
  }

  async download(name: string, to: string): Promise<string> {
    const files = DONE.test(name) ? await this.list(`${name}/`) : [];
    if (!files.some((f) => f.file === LAST)) throw new Error(`No hay ninguna copia completa llamada ${name}`);
    const folder = path.join(to, name);
    await mkdir(path.join(folder, 'archivos'), { recursive: true, mode: 0o700 });
    for (const f of files) {
      const res = await this.call(`leer ${f.file}`, `${this.url}/${f.key}`);
      await pipeline(Readable.fromWeb(res.body as never), fs.createWriteStream(path.join(folder, f.file), { mode: 0o600 }));
    }
    return folder;
  }

  /** Deja las que dice `toKeep`. Borra también los restos de una que se cortó. */
  async prune(keep: number): Promise<void> {
    const all = await this.list();
    const complete = all.filter((o) => o.file === LAST).map((o) => o.copy).sort();
    const newest = complete.at(-1) ?? '';
    const kept = toKeep(complete, keep);
    // El índice primero: si se corta el borrado, lo que quede no parece una copia buena.
    const old = all.filter((o) => !kept.has(o.copy) && o.copy < newest).sort((a, b) => Number(b.file === LAST) - Number(a.file === LAST));
    for (const o of old) await this.call('borrar una copia antigua', `${this.url}/${o.key}`, { method: 'DELETE' });
  }
}

/** Null si no está configurado. Medio configurado es un error: nadie debe creer que tiene copia fuera. */
export function loadExternal(env: NodeJS.ProcessEnv): External | null {
  const names = ['COPIAS_S3_URL', 'COPIAS_S3_ID', 'COPIAS_S3_SECRETO'] as const;
  const missing = names.filter((n) => !env[n]);
  if (missing.length === names.length) return null;
  if (missing.length) throw new Error(`Falta ${missing.join(' y ')}`);
  const url = new URL(env['COPIAS_S3_URL']!);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('COPIAS_S3_URL debe usar https');
  if (url.pathname.length < 2) throw new Error('COPIAS_S3_URL debe terminar con el nombre del almacén');
  return new External(url.href.replace(/\/$/, ''), env['COPIAS_S3_ID']!, env['COPIAS_S3_SECRETO']!, env['COPIAS_S3_REGION'] || 'auto');
}
