import type { MetaAccount } from '../../common/config.js';

/** Lo que el worker averigua de cada credencial y la API enseña. */
export interface CredentialReport {
  account: MetaAccount;
  valid: boolean | null;
  /** Lo que antes ocurra: que caduque o que pierda el acceso a los datos. Null: no caduca. */
  expiresAt: string | null;
  error: string | null;
}
