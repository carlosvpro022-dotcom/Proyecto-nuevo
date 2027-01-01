import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { Inject, Injectable } from '@nestjs/common';
import type { AiReason } from '@nexus/contracts';
import type { z } from 'zod';
import { AI_CONFIG, type AiConfig } from '../../common/config.js';

/** Dólares por millón de tokens, es decir, millonésimas de dólar por token. */
const PRICES: Record<string, { in: number; cached: number; out: number }> = {
  'claude-opus-5-6': { in: 4, cached: 0.2, out: 20 },
  'claude-opus-5-5': { in: 4, cached: 0.2, out: 20 },
  'claude-opus-5': { in: 5, cached: 0.5, out: 25 },
  'claude-opus-4-8': { in: 5, cached: 0.5, out: 25 },
  'claude-sonnet-5-6': { in: 2, cached: 0.1, out: 10 },
  'claude-sonnet-5-5': { in: 2, cached: 0.2, out: 10 },
  'claude-sonnet-5': { in: 2, cached: 0.2, out: 10 },
  'claude-haiku-5-5': { in: 0.1, cached: 0.01, out: 0.5 },
};
/** Un modelo de relevo que no esté en la lista se cuenta por lo más caro. */
const DEAREST = { in: 10, cached: 1, out: 50 };
const priceOf = (model: string) => PRICES[model] ?? DEAREST;
const CACHE_WRITE = 1.25;

const MAX_TOKENS = 6_000;
const TIMEOUT_MS = 90_000;
const RETRY_MS = 2_000;

const MAX_SEARCHES = 5;
const SEARCH_MICROS = 10_000;
const SEARCH_TIMEOUT_MS = 170_000;
/** Cuánto texto trae una búsqueda no se sabe antes: es una reserva holgada, no un máximo exacto. */
const SEARCH_TOKENS = 150_000;

export interface WebSource {
  title: string;
  url: string;
  text: string;
}

export interface Ask<S extends z.ZodType> {
  model: string;
  system: string;
  user: string;
  output: S;
}
export interface Spent {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  micros: number;
}
export type Answer<T> = { ok: true; value: T; spent: Spent } | { ok: false; reason: AiReason; spent: Spent | 'unknown' };

const NOTHING: Spent = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, micros: 0 };

/**
 * El único sitio que habla con Anthropic. Las peticiones no declaran
 * herramientas: lo único que puede volver es un texto con la forma pedida.
 * La excepción es `search`, que solo busca en la web y no lleva datos del negocio.
 */
@Injectable()
export class ClaudeClient {
  private readonly client: Anthropic | null;

  constructor(@Inject(AI_CONFIG) config: AiConfig | null) {
    this.client = config && new Anthropic({
      apiKey: config.key, authToken: null, baseURL: config.url, timeout: config.timeoutMs ?? TIMEOUT_MS, maxRetries: 0, logLevel: 'off',
    });
  }

  get connected(): boolean {
    return this.client !== null;
  }

  /** Reserva para una búsqueda en la web. */
  searchCeiling(model: string): number {
    return Math.ceil((SEARCH_TOKENS * CACHE_WRITE + MAX_TOKENS * 5) * priceOf(model).in + MAX_SEARCHES * SEARCH_MICROS);
  }

  /** Busca y devuelve lo que puede citarse, cada fragmento con su dirección. Las direcciones las da el buscador, no el modelo. */
  async search(model: string, system: string, user: string): Promise<Answer<WebSource[]>> {
    if (!this.client) return { ok: false, reason: 'sin_conectar', spent: NOTHING };
    try {
      const message = await this.client.beta.messages.create({
        model, max_tokens: MAX_TOKENS, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default', system,
        messages: [{ role: 'user', content: user }], output_config: { effort: 'low' },
        tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: MAX_SEARCHES }],
      }, { timeout: SEARCH_TIMEOUT_MS });
      const spent = costOf(model, message);
      spent.micros += (message.usage.server_tool_use?.web_search_requests ?? 0) * SEARCH_MICROS;
      if (message.stop_reason === 'refusal') return { ok: false, reason: 'rechazada', spent };
      const found = new Map<string, WebSource>();
      for (const block of message.content) {
        if (block.type !== 'text') continue;
        for (const c of block.citations ?? []) {
          if (c.type !== 'web_search_result_location' || !/^https?:\/\//.test(c.url)) continue;
          const source = found.get(c.url) ?? { title: c.title ?? c.url, url: c.url, text: '' };
          if (!source.text.includes(c.cited_text)) source.text = `${source.text} ${c.cited_text}`.trim().slice(0, 1_500);
          found.set(c.url, source);
        }
      }
      // Aunque se cortara, lo ya citado vale.
      return { ok: true, value: [...found.values()].slice(0, 20), spent };
    } catch (e) {
      const failure = explain(e);
      console.error('[ia] búsqueda', e instanceof Anthropic.APIError ? `${e.name} ${e.status ?? ''}`.trim() : (e as Error).name);
      return { ok: false, reason: failure.reason, spent: failure.billed ? 'unknown' : NOTHING };
    }
  }

  /** Lo máximo que puede costar: un token nunca ocupa menos de un byte, y el modelo de relevo cobra aparte. */
  ceiling(ask: Ask<z.ZodType>): number {
    const tokens = Buffer.byteLength(ask.system) + Buffer.byteLength(ask.user) + 3_000;
    const own = priceOf(ask.model);
    const relay = PRICES['claude-opus-5']!;
    return Math.ceil(tokens * CACHE_WRITE * (own.in + relay.in) + MAX_TOKENS * (own.out + relay.out));
  }

  async ask<S extends z.ZodType>(ask: Ask<S>, retry = true): Promise<Answer<z.output<S>>> {
    if (!this.client) return { ok: false, reason: 'sin_conectar', spent: NOTHING };
    let message: Anthropic.Beta.BetaMessage;
    try {
      message = await this.client.beta.messages.create({
        model: ask.model,
        max_tokens: MAX_TOKENS,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: [{ type: 'text', text: ask.system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: ask.user }],
        output_config: { effort: 'medium', format: betaZodOutputFormat(ask.output) },
      });
    } catch (e) {
      const failure = explain(e);
      if (failure.again && retry) {
        await new Promise((r) => setTimeout(r, RETRY_MS));
        return this.ask(ask, false);
      }
      // Sin el contenido: el mensaje de error puede citar la petición.
      console.error('[ia]', e instanceof Anthropic.APIError ? `${e.name} ${e.status ?? ''} ${e.requestID ?? ''}`.trim() : (e as Error).name);
      return { ok: false, reason: failure.reason, spent: failure.billed ? 'unknown' : NOTHING };
    }

    const spent = costOf(ask.model, message);
    if (message.stop_reason === 'refusal') return { ok: false, reason: 'rechazada', spent };
    // Cortada o sin la forma pedida: se descarta entera.
    if (message.stop_reason !== 'end_turn') return { ok: false, reason: 'no_valida', spent };
    const text = message.content.findLast((b) => b.type === 'text')?.text ?? '';
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { ok: false, reason: 'no_valida', spent };
    }
    const parsed = ask.output.safeParse(raw);
    return parsed.success ? { ok: true, value: parsed.data, spent } : { ok: false, reason: 'no_valida', spent };
  }
}

/** `billed`: no se sabe si llegó a cobrarse, así que se cuenta entera. */
function explain(e: unknown): { reason: AiReason; again: boolean; billed: boolean } {
  if (e instanceof Anthropic.APIConnectionTimeoutError) return { reason: 'tardanza', again: false, billed: true };
  if (e instanceof Anthropic.APIConnectionError) return { reason: 'saturada', again: true, billed: false };
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return { reason: 'credencial', again: false, billed: false };
  if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError) return { reason: 'saturada', again: true, billed: false };
  if (e instanceof Anthropic.APIError && e.status !== undefined) return { reason: 'error', again: false, billed: false };
  return { reason: 'error', again: false, billed: true };
}

function costOf(asked: string, m: Anthropic.Beta.BetaMessage): Spent {
  // Si hubo relevo, cada modelo cobra lo suyo.
  const parts = m.usage.iterations?.length ? m.usage.iterations : [{ ...m.usage, model: m.model }];
  const spent = { ...NOTHING };
  for (const p of parts) {
    const price = priceOf(('model' in p && p.model) || asked);
    const written = p.cache_creation_input_tokens ?? 0;
    const cached = p.cache_read_input_tokens ?? 0;
    spent.inputTokens += p.input_tokens + written + cached;
    spent.cachedTokens += cached;
    spent.outputTokens += p.output_tokens;
    spent.micros += p.input_tokens * price.in + written * price.in * CACHE_WRITE + cached * price.cached + p.output_tokens * price.out;
  }
  return { ...spent, micros: Math.ceil(spent.micros) };
}
