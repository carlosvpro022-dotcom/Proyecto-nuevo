import { z } from 'zod';

const url = z.string().min(1);

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
    DATABASE_URL: url,
    REDIS_URL: url,
    AUTH_URL: z.url().transform((v) => v.replace(/\/$/, '')),
    AUTH_SECRET_KEY: z.string().min(20),
    STORAGE_URL: z.url().transform((v) => v.replace(/\/$/, '')),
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

// Vacío en el archivo de entorno equivale a no estar.
const optional = z.string().optional().transform((v) => v || undefined);

/** Lo que necesita la API para recibir avisos de Meta. */
const webhookSchema = z
  .object({ WHATSAPP_APP_SECRET: optional, WHATSAPP_VERIFY_TOKEN: optional })
  .refine((c) => !c.WHATSAPP_APP_SECRET === !c.WHATSAPP_VERIFY_TOKEN, 'Faltan WHATSAPP_APP_SECRET o WHATSAPP_VERIFY_TOKEN');
export type WebhookConfig = z.infer<typeof webhookSchema>;
export const WEBHOOK_CONFIG = Symbol('WEBHOOK_CONFIG');

export function loadWebhookConfig(env: NodeJS.ProcessEnv = process.env): WebhookConfig {
  if (env['NODE_ENV'] === 'production' && env['WHATSAPP_ACCESS_TOKEN']) {
    throw new Error('WHATSAPP_ACCESS_TOKEN solo debe estar en el worker, no en la API');
  }
  return parse(webhookSchema, env);
}

/** Credenciales de WhatsApp. Solo las tiene el worker. Null: canal sin conectar. */
const metaSchema = z.object({
  WHATSAPP_ACCESS_TOKEN: z.string().min(20),
  WHATSAPP_PHONE_NUMBER_ID: z.string().regex(/^\d+$/),
  WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().regex(/^\d+$/),
  META_GRAPH_URL: z.url(),
});
export type MetaConfig = z.infer<typeof metaSchema>;
export const META_CONFIG = Symbol('META_CONFIG');

export function loadMetaConfig(env: NodeJS.ProcessEnv = process.env): MetaConfig | null {
  if (!env['WHATSAPP_ACCESS_TOKEN']) return null;
  const real = 'https://graph.facebook.com';
  const url = env['META_GRAPH_URL'] || real;
  // El desvío a una Meta simulada no puede existir en producción: recibiría la credencial.
  if (url !== real && env['NODE_ENV'] !== 'development' && env['NODE_ENV'] !== 'test') {
    throw new Error('META_GRAPH_URL solo se admite en desarrollo y pruebas');
  }
  return parse(metaSchema, { ...env, META_GRAPH_URL: url });
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return parse(schema, env);
}

function parse<S extends z.ZodType>(definition: S, env: NodeJS.ProcessEnv): z.output<S> {
  const parsed = definition.safeParse(env);
  if (!parsed.success) {
    // Solo los nombres: los valores pueden ser secretos.
    const names = parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`);
    throw new Error(`Configuración inválida\n  ${names.join('\n  ')}`);
  }
  return parsed.data;
}
