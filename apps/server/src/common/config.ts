import { z } from 'zod';

const url = z.string().min(1);

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
    DATABASE_URL: url,
    REDIS_URL: url,
    AUTH_URL: z.url().transform((v) => v.replace(/\/$/, '')),
    AUTH_SECRET_KEY: z.string().min(20),
    WEB_ORIGIN: z.url().transform((v) => new URL(v).origin),
    PORT: z.coerce.number().int().default(4000),
    /** Saltos de proxy de confianza delante de la API (la web cuenta como uno). */
    TRUSTED_PROXIES: z.coerce.number().int().min(0).default(1),
  })
  .refine((c) => c.NODE_ENV !== 'production' || c.WEB_ORIGIN.startsWith('https://'), {
    message: 'WEB_ORIGIN debe usar https en producción',
  });

export type Config = z.infer<typeof schema>;
export const CONFIG = Symbol('CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Solo los nombres: los valores pueden ser secretos.
    const names = parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`);
    throw new Error(`Configuración inválida\n  ${names.join('\n  ')}`);
  }
  return parsed.data;
}
