import type { AiBasis } from '@nexus/contracts';
import Link from 'next/link';

export const AiMark = () => <span className="rounded-full bg-violet-100 px-2 py-0.5 text-xs font-medium text-violet-900">IA</span>;

/** En qué se basa un borrador y qué hay que mirar antes de aprobarlo. */
export function Basis({ basis: b }: { basis: AiBasis }) {
  const facts = b.sources.filter((s) => s.kind === 'conocimiento');
  const read = b.sources.find((s) => s.kind === 'mensajes')?.count ?? 0;
  return (
    <div className="space-y-2 text-xs text-slate-800">
      {b.suspicious && (
        <p className="rounded bg-red-100 px-2 py-1 font-medium text-red-900">El cliente intentó dar órdenes a la IA. Lee la conversación antes de aprobar.</p>
      )}
      {b.warnings.length > 0 && (
        <div className="rounded bg-orange-100 px-2 py-1 text-orange-950">
          <p className="font-medium">Revisa antes de aprobar:</p>
          <ul className="list-disc pl-4">{b.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </div>
      )}
      {b.missing.length > 0 && (
        <p>
          <strong>Le falta saber:</strong> {b.missing.join(' · ')}.{' '}
          <Link href="/ia/conocimiento" className="text-marca underline">
            Ver el conocimiento
          </Link>
        </p>
      )}
      <details>
        <summary className="cursor-pointer">
          Se basa en {read === 1 ? '1 mensaje' : `${read} mensajes`} y {facts.length ? facts.map((f) => `«${f.title}»`).join(', ') : 'nada del conocimiento del negocio'}
        </summary>
        {facts.map((f) => (
          <blockquote key={f.id} className="mt-1 border-l-4 border-slate-300 pl-2 whitespace-pre-wrap">
            <strong>{f.title}.</strong> {f.text}
          </blockquote>
        ))}
      </details>
    </div>
  );
}
