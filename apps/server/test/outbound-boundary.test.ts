// Criterio 2.5: CI falla si algo distinto de la pasarela sale al exterior.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../../..');

/** Quién puede hacer cada cosa. Ampliar esta lista es una decisión de arquitectura. */
const RULES: Array<{ what: string; pattern: RegExp; allowed: string[] }> = [
  {
    what: 'nombrar un destino de Meta',
    pattern: /graph(?:-video)?\.facebook\.com|facebook-nodejs-business-sdk/,
    // El único sitio donde está la dirección; las credenciales solo las carga el worker.
    allowed: ['apps/server/src/common/config.ts'],
  },
  {
    what: 'escribir en WhatsApp',
    pattern: /messaging_product/,
    allowed: ['apps/server/src/modules/outbound/'],
  },
  {
    what: 'escribir en Meta',
    pattern: /\bGraphWriter\b|graph\.writer/,
    allowed: ['apps/server/src/modules/outbound/', 'apps/server/src/worker.module.ts'],
  },
  {
    what: 'usar la pasarela de salida',
    pattern: /outbound\.gateway|\bOutboundGateway\b|\.deliver\(/,
    allowed: [
      'apps/server/src/modules/outbound/',
      'apps/server/src/modules/approvals/execution.service.ts',
      'apps/server/src/worker.module.ts',
    ],
  },
  {
    what: 'hacer peticiones de red desde el servidor',
    pattern: /\bfetch\(|from ['"](?:node:)?(?:https?|http2|net|tls|undici|axios|got|aws4fetch)['"]|require\(/,
    allowed: [
      'apps/server/src/modules/outbound/',
      'apps/server/src/modules/auth/auth.client.ts',
      'apps/server/src/modules/files/storage.client.ts',
      // Solo lee: la prueba «el lector de Meta no puede escribir» lo comprueba.
      'apps/server/src/modules/meta/graph.reader.ts',
      // Las copias, ya cifradas, al almacén externo. No forma parte de la API ni del worker.
      'apps/server/src/cli/externo.ts',
      'apps/web/',
    ],
  },
  {
    what: 'llamar a Anthropic',
    pattern: /@anthropic-ai\/|api\.anthropic\.com/,
    allowed: ['apps/server/src/modules/ai/claude.client.ts', 'apps/server/src/common/config.ts'],
  },
  {
    what: 'registrar una ejecución',
    pattern: /insert\s+into\s+(?:nexus\.)?outbound_executions/i,
    allowed: ['apps/server/src/modules/approvals/execution.service.ts'],
  },
];

function violations(file: string, source: string): string[] {
  return RULES.filter((r) => r.pattern.test(source) && !r.allowed.some((a) => file.startsWith(a))).map((r) => `${file}: ${r.what}`);
}

function sources(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const file = `${dir}/${e.name}`;
    if (e.isDirectory()) return ['node_modules', 'dist', '.next', 'test', 'ensayo'].includes(e.name) ? [] : sources(file);
    return /\.[cm]?[jt]sx?$/.test(e.name) ? [file] : [];
  });
}

describe('frontera de salida', () => {
  it('solo la pasarela sale al exterior', () => {
    const files = [...sources('apps'), ...sources('packages')];
    expect(files.length).toBeGreaterThan(20);
    expect(files.flatMap((f) => violations(f, fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual([]);
  });

  it('detecta un incumplimiento', () => {
    const file = 'apps/server/src/modules/crm/atajo.ts';
    expect(violations(file, `await fetch('https://graph.facebook.com/v27.0/me/messages')`)).toHaveLength(2);
    expect(violations(file, `import { OutboundGateway } from '../outbound/outbound.gateway.js'`)).toHaveLength(1);
    expect(violations(file, `INSERT INTO outbound_executions (approval_id) values ($1)`)).toHaveLength(1);
  });

  it('el lector de Meta no puede escribir', () => {
    const source = fs.readFileSync(path.join(ROOT, 'apps/server/src/modules/meta/graph.reader.ts'), 'utf8');
    expect(source).toMatch(/\bfetch\(url, \{/);
    expect(source).not.toMatch(/method|body\s*:|POST|PUT|PATCH|DELETE/);
  });

  it('6.4 · la IA no tiene a mano nada que apruebe, ejecute o envíe', () => {
    const files = sources('apps/server/src/modules/ai');
    expect(files.length).toBeGreaterThan(5);
    const forbidden = /ProposalsService|ExecutionService|\/outbound\/|insert into approvals|state\s*=\s*'(?:approved|executing|executed)'/;
    const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    expect(files.filter((f) => forbidden.test(read(f)))).toEqual([]);
    // La única herramienta es buscar en la web, en una petición aparte que no lleva datos del negocio.
    expect(files.flatMap((f) => [...read(f).matchAll(/\btools\s*:.*/g)].map((m) => `${path.basename(f)} ${m[0]}`))).toEqual([
      "claude.client.ts tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: MAX_SEARCHES }],",
    ]);
  });

  it('4.5 · no hay nada de Instagram: ni permisos, ni tablas, ni pantallas', () => {
    const files = [...sources('apps'), ...sources('packages'), ...fs.readdirSync(path.join(ROOT, 'db/migrations')).map((f) => `db/migrations/${f}`)];
    expect(files.some((f) => f.endsWith('0003_messenger_y_pagina.sql'))).toBe(true);
    expect(files.filter((f) => /instagram|\big_/i.test(f + fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual([]);
  });

  it('la API no carga la pasarela, el lector de Meta ni el cliente de Anthropic', () => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = fs.readFileSync(file, 'utf8');
      for (const [, spec] of source.matchAll(/from '(\.[^']+)\.js'/g)) visit(path.resolve(path.dirname(file), `${spec}.ts`));
    };
    visit(path.join(ROOT, 'apps/server/src/main.worker.ts'));
    expect([...seen].filter((f) => f.includes('/cli/'))).toEqual([]);
    seen.clear();
    visit(path.join(ROOT, 'apps/server/src/main.api.ts'));
    expect(seen.size).toBeGreaterThan(10);
    expect([...seen].filter((f) => /\/outbound\/|graph\.reader|claude\.client|\/cli\//.test(f))).toEqual([]);
  });
});
