import { Inject, Injectable } from '@nestjs/common';
import type { MetaAccount } from '../../common/config.js';
import { Db } from '../../common/db.js';
import type { CredentialReport } from './credential.report.js';
import { GraphReader } from './graph.reader.js';

/** Pregunta a Meta cuándo caduca cada credencial, para avisar antes de que todo deje de salir. */
@Injectable()
export class CredentialsCheck {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(GraphReader) private readonly graph: GraphReader,
  ) {}

  async run(): Promise<void> {
    const { config } = this.graph;
    const accounts = (['whatsapp', 'page', 'ads'] as const).filter((a) => config[a]);
    const reports: CredentialReport[] = [];
    for (const account of config.app ? accounts : []) reports.push(await this.inspect(account));
    await this.db.query(
      `insert into system_marks (name, detail) values ('credenciales', $1) on conflict (name) do update set at = now(), detail = $1`,
      [{ unwatched: accounts.length > 0 && !config.app, accounts: reports }],
    );
  }

  private async inspect(account: MetaAccount): Promise<CredentialReport> {
    try {
      const d = await this.graph.inspect(account);
      // Meta pone cero cuando no caduca.
      const dates = [d.expires_at, d.data_access_expires_at].filter((t): t is number => Boolean(t));
      return { account, valid: d.is_valid ?? null, expiresAt: dates.length ? new Date(Math.min(...dates) * 1000).toISOString() : null, error: null };
    } catch (e) {
      return { account, valid: null, expiresAt: null, error: (e as Error).message.slice(0, 300) };
    }
  }
}
