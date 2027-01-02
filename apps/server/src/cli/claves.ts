import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

// Uso: node claves.js archivo. Crea las claves de una instalación con Docker en un solo equipo (carpeta `pc`).
const file = process.argv[2];
if (!file) throw new Error('Falta el archivo de destino');
const secret = (bytes = 24) => randomBytes(bytes).toString('hex');
const kid = randomUUID();
const { privateKey } = await generateKeyPair('ES256', { extractable: true });
const jwk = { ...(await exportJWK(privateKey)), kid, alg: 'ES256', use: 'sig', key_ops: ['sign', 'verify'] };
const service = await new SignJWT({ role: 'service_role' })
  .setProtectedHeader({ alg: 'ES256', kid }).setIssuer('http://auth:9999').setIssuedAt().setExpirationTime('10y').sign(privateKey);

// `wx`: si el archivo ya existe, da error. Con otras claves no se abrirían los datos.
fs.writeFileSync(file, `# Claves de este equipo. No las mandes a nadie ni las subas a ningún sitio.

# --- Lo que puedes cambiar ---
# Dirección con la que se abre Nexus.
WEB_ORIGIN=http://localhost:3000
# «pruebas» solo escribe a los números de DESTINOS_DE_PRUEBA, separados por comas. «produccion», a cualquiera.
ENTORNO=pruebas
DESTINOS_DE_PRUEBA=
# Acceso desde internet: con él, WEB_ORIGIN es https://TU-DOMINIO y TRUSTED_PROXIES es 2.
TUNEL_TOKEN=
TRUSTED_PROXIES=1
# Copia fuera de este equipo (Cloudflare R2).
COPIAS_S3_URL=
COPIAS_S3_ID=
COPIAS_S3_SECRETO=
# Meta y Anthropic. De dónde sale cada uno: README.md
META_APP_ID=
META_APP_SECRET=
META_VERIFY_TOKEN=
WHATSAPP_ACCESS_TOKEN=
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_BUSINESS_ACCOUNT_ID=
FACEBOOK_PAGE_ID=
FACEBOOK_PAGE_ACCESS_TOKEN=
META_AD_ACCOUNT_ID=
META_ADS_ACCESS_TOKEN=
ANTHROPIC_API_KEY=

# --- Lo que no se toca ---
# GUARDA ESTA TAMBIÉN EN TU GESTOR DE CONTRASEÑAS: sin ella las copias no se pueden abrir.
COPIAS_CLAVE=${secret(32)}
PG_PASSWORD=${secret()}
APP_DB_PASSWORD=${secret()}
AUTH_JWT_SECRET=${secret()}
AUTH_JWT_KEYS='${JSON.stringify([jwk])}'
AUTH_SECRET_KEY=${service}
`, { mode: 0o600, flag: 'wx' });
console.log('Claves creadas');
