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
  // Dentro del propio equipo no hay red que escuchar.
  .refine((c) => c.NODE_ENV !== 'production' || c.WEB_ORIGIN.startsWith('https://') || new URL(c.WEB_ORIGIN).hostname === 'localhost', {
    message: 'WEB_ORIGIN debe usar https en producción',
  });

export type Config = z.infer<typeof schema>;
export const CONFIG = Symbol('CONFIG');

// Vacío en el archivo de entorno equivale a no estar.
const optional = z.string().optional().transform((v) => v || undefined);

/** Lo que necesita la API para recibir avisos de Meta. */
const webhookSchema = z
  .object({ META_APP_SECRET: optional, META_VERIFY_TOKEN: optional })
  .refine((c) => !c.META_APP_SECRET === !c.META_VERIFY_TOKEN, 'Faltan META_APP_SECRET o META_VERIFY_TOKEN');
export type WebhookConfig = z.infer<typeof webhookSchema>;
export const WEBHOOK_CONFIG = Symbol('WEBHOOK_CONFIG');

export function loadWebhookConfig(env: NodeJS.ProcessEnv = process.env): WebhookConfig {
  const leaked = ['WHATSAPP_ACCESS_TOKEN', 'FACEBOOK_PAGE_ACCESS_TOKEN', 'META_ADS_ACCESS_TOKEN', 'ANTHROPIC_API_KEY'].find((name) => env[name]);
  if (env['NODE_ENV'] === 'production' && leaked) throw new Error(`${leaked} solo debe estar en el worker, no en la API`);
  return parse(webhookSchema, env);
}

/** Credenciales de Meta. Solo las tiene el worker. Null: canal sin conectar. */
const whatsappSchema = z.object({
  WHATSAPP_ACCESS_TOKEN: z.string().min(20),
  WHATSAPP_PHONE_NUMBER_ID: z.string().regex(/^\d+$/),
  WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().regex(/^\d+$/),
});
/** La página sirve para Messenger y para las publicaciones. */
const pageSchema = z.object({
  FACEBOOK_PAGE_ACCESS_TOKEN: z.string().min(20),
  FACEBOOK_PAGE_ID: z.string().regex(/^\d+$/),
});
/** La cuenta publicitaria. Los anuncios salen a nombre de la página. */
const adsSchema = pageSchema.extend({
  META_ADS_ACCESS_TOKEN: z.string().min(20),
  META_AD_ACCOUNT_ID: z.string().regex(/^\d+$/, 'solo los números, sin «act_»'),
});
/** Con la aplicación se pregunta a Meta cuándo caduca cada credencial. */
const appSchema = z.object({ META_APP_ID: z.string().regex(/^\d+$/), META_APP_SECRET: z.string().min(1) });
/** Sin decirlo, no es producción: un olvido frena las salidas, no las suelta. */
const placeSchema = z
  .object({ NODE_ENV: optional, ENTORNO: z.enum(['', 'local', 'pruebas', 'produccion']).default(''), DESTINOS_DE_PRUEBA: z.string().default('') })
  .refine((c) => c.NODE_ENV !== 'production' || c.ENTORNO, 'Falta ENTORNO: «pruebas» o «produccion»');
export interface MetaConfig {
  /** Fuera de producción, a la Meta real solo se escribe a estos destinos. Null: sin restricción. */
  onlyTo: string[] | null;
  app: { id: string; secret: string } | null;
  graphUrl: string;
  whatsapp: { token: string; phoneNumberId: string; accountId: string } | null;
  page: { token: string; id: string } | null;
  ads: { token: string; account: string } | null;
}
export type MetaAccount = 'whatsapp' | 'page' | 'ads';
export const META_CONFIG = Symbol('META_CONFIG');

export function loadMetaConfig(env: NodeJS.ProcessEnv = process.env): MetaConfig {
  const real = 'https://graph.facebook.com';
  const graphUrl = env['META_GRAPH_URL'] || real;
  // El desvío a una Meta simulada no puede existir en producción: recibiría la credencial.
  if (graphUrl !== real && env['NODE_ENV'] !== 'development' && env['NODE_ENV'] !== 'test') {
    throw new Error('META_GRAPH_URL solo se admite en desarrollo y pruebas');
  }
  const wa = env['WHATSAPP_ACCESS_TOKEN'] ? parse(whatsappSchema, env) : null;
  const page = env['FACEBOOK_PAGE_ACCESS_TOKEN'] ? parse(pageSchema, env) : null;
  const ads = env['META_ADS_ACCESS_TOKEN'] ? parse(adsSchema, env) : null;
  const place = parse(placeSchema, env);
  const app = env['META_APP_ID'] ? parse(appSchema, env) : null;
  return {
    graphUrl,
    onlyTo: place.ENTORNO === 'produccion' || graphUrl !== real ? null : place.DESTINOS_DE_PRUEBA.split(',').map((d) => d.replace(/[\s+]/g, '')).filter(Boolean),
    app: app && { id: app.META_APP_ID, secret: app.META_APP_SECRET },
    whatsapp: wa && {
      token: wa.WHATSAPP_ACCESS_TOKEN, phoneNumberId: wa.WHATSAPP_PHONE_NUMBER_ID, accountId: wa.WHATSAPP_BUSINESS_ACCOUNT_ID,
    },
    page: page && { token: page.FACEBOOK_PAGE_ACCESS_TOKEN, id: page.FACEBOOK_PAGE_ID },
    ads: ads && { token: ads.META_ADS_ACCESS_TOKEN, account: `act_${ads.META_AD_ACCOUNT_ID}` },
  };
}

/** Credencial de Anthropic. Solo la tiene el worker. Null: sin conectar. */
export interface AiConfig {
  key: string;
  url: string;
  timeoutMs?: number;
}
export const AI_CONFIG = Symbol('AI_CONFIG');

export function loadAiConfig(env: NodeJS.ProcessEnv = process.env): AiConfig | null {
  const real = 'https://api.anthropic.com';
  const url = env['ANTHROPIC_URL'] || real;
  if (url !== real && env['NODE_ENV'] !== 'development' && env['NODE_ENV'] !== 'test') {
    throw new Error('ANTHROPIC_URL solo se admite en desarrollo y pruebas');
  }
  if (!env['ANTHROPIC_API_KEY']) return null;
  return { key: parse(z.object({ ANTHROPIC_API_KEY: z.string().min(20) }), env).ANTHROPIC_API_KEY, url };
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
