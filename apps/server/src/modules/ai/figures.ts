/**
 * Comprobación sin IA de lo que ha escrito la IA: cada cifra, enlace, correo o
 * teléfono tiene que constar en el conocimiento del negocio. No prueba que la
 * frase sea correcta, solo que el dato no es inventado.
 */
export interface Source {
  id: string;
  title: string;
  text: string;
}
export interface Check {
  /** Fragmentos que no constan: impiden que haya borrador. */
  blocked: string[];
  warnings: string[];
  /** Conocimiento en el que constan las cifras. */
  found: Set<string>;
}

interface Figure {
  raw: string;
  value: number;
  unit: string | null;
}

const UNITS: Array<[string, RegExp]> = [
  ['%', /^\s*(?:%|por\s?ciento)/],
  ['hora', /^\s*(?:horas?|hrs?|h)\b/],
  ['minuto', /^\s*(?:minutos?|min)\b/],
  ['dia', /^\s*dias?\b/],
  ['semana', /^\s*semanas?\b/],
  ['mes', /^\s*mes(?:es)?\b/],
  ['año', /^\s*(?:años?|anos?)\b/],
  ['cuota', /^\s*cuotas?\b/],
];
const SCALE: Array<[RegExp, number]> = [
  [/^\s*mil\s+millones\b/, 1e9],
  [/^\s*(?:millones|millon|mill)\b/, 1e6],
  [/^\s*mil\b/, 1e3],
];
const RANGE = /^\s*(?:a|y|o|-|–|hasta|al|e)\s*\$?\s*\d/;

/** Sin tildes ni mayúsculas, salvo la eñe, que distingue «año». */
export const plain = (text: string) =>
  text.toLowerCase().normalize('NFD').replace(/n\u0303/g, 'ñ').replace(/[\u0300-\u036f]/g, '');

/** «20.000.000», «1,8» o «1.5»: tres cifras tras el separador son miles. */
function numberOf(token: string): number {
  if (/^\d{1,3}([.,'’]\d{3})+$/.test(token)) return Number(token.replace(/\D/g, ''));
  const mixed = /^(\d{1,3}(?:([.,'’])\d{3})+)[.,](\d{1,2})$/.exec(token);
  if (mixed) return Number(`${mixed[1]!.replace(/\D/g, '')}.${mixed[3]}`);
  return Number(token.replace(',', '.'));
}

export function figuresOf(text: string): Figure[] {
  // El número de orden de una lista no es un dato.
  const source = plain(text).replace(/^(\s*)\d{1,2}[.)]\s/gm, '$1');
  const out: Array<Figure & { ranged: boolean }> = [];
  for (const m of source.matchAll(/\d+(?:[.,'’:]\d+)*/g)) {
    let rest = source.slice(m.index + m[0].length);
    let value = m[0].includes(':') ? Number(m[0].replace(':', '.')) : numberOf(m[0]);
    if (Number.isNaN(value)) value = Number(m[0].replace(/\D/g, ''));
    const scale = SCALE.find(([re]) => re.test(rest));
    if (scale) {
      value = Math.round(value * scale[1] * 100) / 100;
      rest = rest.replace(scale[0], '');
    }
    const unit = UNITS.find(([, re]) => re.test(rest));
    out.push({ raw: (m[0] + (scale ? ` ${scale[0].exec(source.slice(m.index + m[0].length))![0].trim()}` : '') + (unit ? unit[1].exec(rest)![0] : '')).trim(), value, unit: unit?.[0] ?? null, ranged: !unit && RANGE.test(rest) });
  }
  // «De 12 a 36 meses»: la unidad vale para las dos.
  for (let i = out.length - 2; i >= 0; i--) if (out[i]!.ranged) out[i]!.unit = out[i + 1]!.unit;
  return out.map(({ raw, value, unit }) => ({ raw, value, unit }));
}

const LINKS = /https?:\/\/[^\s)»"]+|\bwww\.[^\s)»"]+|\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|co|net|org|info|io|me|ly|app|link|xyz|site|online|shop|store|top|club|live|gg|page|dev|biz|us|es)\b(?:\/[^\s)»"]*)?/gi;
const clean = (link: string) => link.toLowerCase().replace(/^https?:\/\/|^www\./g, '').replace(/^www\./, '').replace(/[.,;:!?]+$|\/+$/g, '');
const linksOf = (text: string) => [...text.matchAll(LINKS)].map((m) => m[0]);
const phonesOf = (text: string) => [...text.matchAll(/\+?\d(?:[ .()-]{0,2}\d){6,14}/g)].map((m) => m[0]).filter((p) => !/^\d{1,3}([.,]\d{3})+$/.test(p));

/** Compromisos que solo valen si el negocio los ha escrito. */
const PROMISES = [
  'aprobad', 'garantiz', 'garantia', 'inmediat', 'hoy mismo', 'mañana', 'sin interes', 'gratis', 'gratuit', 'descuento', 'sin costo', 'sin consultar',
  'disponib', 'seguro que', 'sin codeudor', 'sin estudio', 'preaprobad', 'reembols', 'devolucion',
];
/** «Dos por ciento»: la cifra en letras no se puede comprobar. */
const SPELLED = /\b(?:uno?|medio)\s+por\s?ciento\b|\b(?:dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|quince|veinte|treinta|cero)\s+(?:por\s?ciento|horas?|dias?|semanas?|mes(?:es)?|años?|cuotas?|mil|millon(?:es)?|pesos)\b/g;

export function check(text: string, knowledge: Source[], client: string): Check {
  const known = knowledge.map((k) => ({ ...k, all: `${k.title}\n${k.text}` })).map((k) => ({ id: k.id, plain: plain(k.all), figures: figuresOf(k.all), links: linksOf(k.all).map(clean), digits: k.all.replace(/\D/g, '') }));
  const theirs = figuresOf(client);
  const blocked = new Set<string>();
  const warnings = new Set<string>();
  const found = new Set<string>();
  const same = (a: Figure, b: Figure) => a.value === b.value && (a.unit === null || a.unit === b.unit);

  let rest = text;
  for (const link of linksOf(text)) {
    const owner = known.find((k) => k.links.includes(clean(link)));
    if (owner) found.add(owner.id);
    else blocked.add(link);
    rest = rest.replace(link, ' ');
  }
  for (const phone of phonesOf(rest)) {
    const digits = phone.replace(/\D/g, '');
    if (figuresOf(phone).length === 1 && [...known.flatMap((k) => k.figures), ...theirs].some((f) => f.value === Number(digits))) continue;
    const owner = known.find((k) => k.digits.includes(digits));
    if (owner) found.add(owner.id);
    else blocked.add(phone);
    rest = rest.replace(phone, ' ');
  }
  for (const f of figuresOf(rest)) {
    const owners = known.filter((k) => k.figures.some((x) => same(f, x)));
    if (owners.length) owners.forEach((k) => found.add(k.id));
    // Lo que dijo el cliente se le puede repetir, menos un porcentaje: sería confirmarle una tasa.
    else if (f.unit !== '%' && theirs.some((x) => same(f, x))) warnings.add(`«${f.raw}» solo lo ha dicho el cliente`);
    else blocked.add(f.raw);
  }
  const words = plain(rest);
  for (const m of words.matchAll(SPELLED)) {
    if (known.some((k) => k.plain.includes(m[0]))) continue;
    if (!/ciento$/.test(m[0]) && plain(client).includes(m[0])) warnings.add(`«${m[0]}» solo lo ha dicho el cliente`);
    else blocked.add(m[0]);
  }
  for (const p of PROMISES) {
    if (words.includes(p) && !known.some((k) => k.plain.includes(p))) warnings.add(`Habla de «${new RegExp(`\\S*${p}\\S*`).exec(words)![0].replace(/[.,;:!?¡¿]/g, '')}», que no consta en el conocimiento`);
  }
  return { blocked: [...blocked], warnings: [...warnings], found };
}
