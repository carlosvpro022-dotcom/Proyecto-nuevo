import { randomUUID } from 'node:crypto';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { MAX_IMPORT_ROWS, type ImportResult } from '@nexus/contracts';
import { Db } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { lockIdentities } from '../conversations/identity.js';

const COLUMNS = {
  phone: ['telefono', 'celular', 'movil', 'phone', 'whatsapp', 'numero', 'telefono movil', 'numero de telefono', 'mobile'],
  name: ['nombre', 'name', 'cliente', 'nombre completo', 'contacto'],
  notes: ['notas', 'nota', 'notes', 'observaciones', 'comentarios'],
};
const MAX_SHOWN = 50;

/** Crea los contactos que faltan. No toca los que ya existen ni anota ningún permiso. */
@Injectable()
export class ImportService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async run(actor: Actor, file: Buffer, prefix: string, apply: boolean): Promise<ImportResult> {
    const [header, ...records] = parseCsv(decode(file));
    const titles = header?.cells.map(plain) ?? [];
    const column = (names: string[]) => titles.findIndex((t) => names.includes(t));
    const at = { phone: column(COLUMNS.phone), name: column(COLUMNS.name), notes: column(COLUMNS.notes) };
    if (at.phone < 0) throw new BadRequestException('La primera fila debe tener los títulos, y uno de ellos «Teléfono»');
    if (records.length > MAX_IMPORT_ROWS) throw new BadRequestException(`Son más de ${MAX_IMPORT_ROWS} filas: divide el archivo`);

    const people = new Map<string, { name: string | null; notes: string | null }>();
    const invalid: ImportResult['invalid'] = [];
    let repeated = 0;
    for (const { line, cells } of records) {
      const phone = normalizePhone(cells[at.phone] ?? '', prefix);
      const text = (i: number, max: number) => (i < 0 ? null : cells[i]?.trim().slice(0, max) || null);
      if (!phone) invalid.push({ line, reason: cells[at.phone]?.trim() ? 'El teléfono no es válido' : 'Falta el teléfono' });
      else if (people.has(phone)) repeated++;
      else people.set(phone, { name: text(at.name, 120), notes: text(at.notes, 4000) });
    }

    return this.db.tx(async (q) => {
      if (apply) await lockIdentities(q);
      const { rows } = await q.query<{ value: string }>(
        `select value from contact_identities where channel = 'whatsapp' and kind = 'phone' and value = any($1)`,
        [[...people.keys()]],
      );
      for (const r of rows) people.delete(r.value);
      const fresh = [...people].map(([phone, p]) => ({ id: randomUUID(), phone, ...p }));
      if (apply && fresh.length) {
        await q.query(`insert into contacts (id, name, notes) select * from unnest($1::uuid[], $2::text[], $3::text[])`, [
          fresh.map((f) => f.id), fresh.map((f) => f.name), fresh.map((f) => f.notes),
        ]);
        await q.query(
          `insert into contact_identities (contact_id, channel, kind, value) select id, 'whatsapp', 'phone', value from unnest($1::uuid[], $2::text[]) t(id, value)`,
          [fresh.map((f) => f.id), fresh.map((f) => f.phone)],
        );
        await this.audit.record(q, actor, 'contactos.importados', null, { created: fresh.length, existing: rows.length, invalid: invalid.length });
      }
      return {
        applied: apply, rows: records.length, created: fresh.length, existing: rows.length, repeated,
        invalid: invalid.slice(0, MAX_SHOWN), invalidCount: invalid.length,
      };
    });
  }
}

const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Excel en español suele guardar en Windows-1252, no en UTF-8. */
export function decode(file: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(file);
  } catch {
    return new TextDecoder('windows-1252').decode(file);
  }
}

/** Con «+» o «00» el número ya trae su país; si no, se le pone el prefijo indicado. */
export function normalizePhone(text: string, prefix: string): string | null {
  const v = text.replace(/[\s().'\u00a0-]/g, '');
  if (!/^\+?\d+$/.test(v)) return null;
  const international = /^(\+|00)/.test(v);
  const digits = v.replace(/^(\+|00)/, '');
  const full = international || (digits.startsWith(prefix) && digits.length >= 11) ? digits : prefix + digits;
  return /^[1-9]\d{8,14}$/.test(full) ? full : null;
}

/** Separador «;», «,» o tabulador, con comillas y saltos de línea dentro de ellas. */
export function parseCsv(text: string): Array<{ line: number; cells: string[] }> {
  const src = text.replace(/^\ufeff/, '');
  const first = src.split(/\r?\n/, 1)[0]!;
  const separator = [';', ',', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0]!;
  const out: Array<{ line: number; cells: string[] }> = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let start = 1;
  const endRow = () => {
    cells.push(cell);
    if (cells.some((c) => c.trim())) out.push({ line: start, cells });
    cells = [];
    cell = '';
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === '\n') line++;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (src[i + 1] === '"') cell += src[++i]!;
      else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === separator) {
      cells.push(cell);
      cell = '';
    } else if (c === '\n') {
      endRow();
      start = line;
    } else if (c !== '\r') cell += c;
  }
  endRow();
  return out;
}
