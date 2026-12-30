'use client';

import { ROLES, type AuditEntry, type BusinessProfile, type EmergencyStop, type Role, type User } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { Button, Card, Failure, Input, Select, when } from '@/components/ui';
import { api, field, messageOf, useAction, useResource } from '@/lib/api';
import { useUser } from '@/lib/user';

const ROLE_NAMES: Record<Role, string> = { propietario: 'Propietario', marketing: 'Marketing', asesor: 'Asesor' };
const STATUS_NAMES: Record<User['status'], string> = { invited: 'Pendiente de usar su enlace', active: 'Activo', disabled: 'Desactivado' };

export default function SettingsPage() {
  const owner = useUser().role === 'propietario';
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Configuración y seguridad</h1>
      <Emergency owner={owner} />
      <Business owner={owner} />
      {owner && <People />}
      {owner && <Audit />}
    </div>
  );
}

function Emergency({ owner }: { owner: boolean }) {
  const { data, error: loadError, reload } = useResource<EmergencyStop>('/settings/emergency-stop');
  const { busy, error, run } = useAction();
  if (!data) return <Card title="Parada de emergencia"><Failure>{loadError}</Failure></Card>;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    void run(async () => {
      await api('PUT', '/settings/emergency-stop', { active: !data!.active, reason: new FormData(form).get('reason') });
      form.reset();
      await reload();
    });
  }
  return (
    <Card title="Parada de emergencia">
      <p className="text-sm">
        Estado: <strong>{data.active ? 'activa, no sale nada' : 'desactivada'}</strong>
        {data.reason && ` · ${data.reason} (${when(data.changedAt)})`}
      </p>
      <p className="mt-2 text-sm text-slate-600">
        Detiene todas las salidas y retira lo aprobado que aún no haya salido; después habrá que proponerlo de nuevo. No pausa las campañas
        que ya estén activas en Meta.
      </p>
      {owner && (
        <form onSubmit={submit} className="mt-4 space-y-3">
          <Input label="Motivo" name="reason" maxLength={500} required />
          <Failure>{error}</Failure>
          <Button type="submit" tone={data.active ? 'primary' : 'danger'} disabled={busy}>
            {data.active ? 'Reanudar las salidas' : 'Detener todas las salidas'}
          </Button>
        </form>
      )}
    </Card>
  );
}

function Business({ owner }: { owner: boolean }) {
  const { data, error: loadError } = useResource<BusinessProfile>('/settings/business');
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState(false);
  if (!data) return <Card title="Negocio"><Failure>{loadError}</Failure></Card>;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    setSaved(false);
    void run(async () => {
      await api('PUT', '/settings/business', {
        name: field(f, 'name'),
        country: field(f, 'country').toUpperCase(),
        currency: field(f, 'currency').toUpperCase(),
        timeZone: field(f, 'timeZone'),
      });
      setSaved(true);
    });
  }
  const common = { disabled: !owner, required: true };
  return (
    <Card title="Negocio">
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Input label="Nombre" name="name" defaultValue={data.name ?? ''} maxLength={160} {...common} />
          <Select label="Zona horaria" name="timeZone" defaultValue={data.timeZone ?? ''} {...common}>
            <option value="" disabled>
              Elige una
            </option>
            {Intl.supportedValuesOf('timeZone').map((z) => (
              <option key={z}>{z}</option>
            ))}
          </Select>
          <Input label="País" name="country" defaultValue={data.country ?? ''} maxLength={2} hint="Dos letras, p. ej. ES" {...common} />
          <Input label="Moneda" name="currency" defaultValue={data.currency ?? ''} maxLength={3} hint="Tres letras, p. ej. EUR" {...common} />
        </div>
        <Failure>{error}</Failure>
        {owner && (
          <div className="flex items-center gap-3">
            <Button type="submit" disabled={busy}>
              Guardar
            </Button>
            {saved && <span role="status" className="text-sm text-green-800">Guardado</span>}
          </div>
        )}
      </form>
    </Card>
  );
}

function People() {
  const me = useUser();
  const { data, error: loadError, reload } = useResource<User[]>('/users');
  const { busy, error, run } = useAction();
  const [link, setLink] = useState<{ name: string; url: string }>();

  const issue = (method: string, path: string, body?: object) =>
    run(async () => {
      try {
        const res = await api<{ user: User; link: string }>(method, path, body);
        setLink({ name: res.user.name, url: res.link });
      } finally {
        await reload();
      }
    });
  const change = (id: string, body: object) =>
    run(async () => {
      try {
        await api('PATCH', `/users/${id}`, body);
      } finally {
        await reload();
      }
    });

  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    void issue('POST', '/users', Object.fromEntries(new FormData(form))).then((ok) => ok && form.reset());
  }

  return (
    <Card title="Personas">
      <Failure>{error ?? loadError}</Failure>
      {link && (
        <div role="status" className="mb-4 space-y-2 rounded-md bg-amber-50 p-3 text-sm text-amber-950">
          <p>
            Entrega este enlace a <strong>{link.name}</strong> por un medio privado. Sirve una sola vez y solo se muestra ahora.
          </p>
          <code data-testid="enlace" className="block break-all">
            {link.url}
          </code>
          <div className="flex gap-2">
            <Button tone="plain" onClick={() => void run(() => navigator.clipboard.writeText(link.url))}>
              Copiar
            </Button>
            <Button tone="plain" onClick={() => setLink(undefined)}>
              Ocultar
            </Button>
          </div>
        </div>
      )}
      <ul className="divide-y divide-slate-200">
        {data?.map((u) => (
          <li key={u.id} aria-label={u.name} className="flex flex-wrap items-end justify-between gap-3 py-3">
            <div className="min-w-0">
              <p className="font-medium">
                {u.name} {u.id === me.id && <span className="text-sm font-normal text-slate-600">(tú)</span>}
              </p>
              <p className="text-sm break-all text-slate-600">
                {u.email} · {STATUS_NAMES[u.status]} · Doble factor: {u.mfaEnrolled ? 'sí' : 'no'}
              </p>
            </div>
            {u.id === me.id ? (
              <span className="text-sm">{ROLE_NAMES[u.role]}</span>
            ) : (
              <div className="flex flex-wrap items-end gap-2">
                <Select label="Función" value={u.role} disabled={busy} onChange={(e) => void change(u.id, { role: e.target.value })}>
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_NAMES[r]}
                    </option>
                  ))}
                </Select>
                {u.status !== 'disabled' && (
                  <Button tone="plain" disabled={busy} onClick={() => {
                      const leaves = `${u.name} quedará fuera hasta que use el enlace nuevo. ¿Continuar?`;
                      if (u.status === 'invited' || confirm(leaves)) void issue('POST', `/users/${u.id}/access-link`);
                    }}>
                    {u.status === 'invited' ? 'Nuevo enlace' : 'Restablecer acceso'}
                  </Button>
                )}
                <Button tone="plain" disabled={busy} onClick={() => {
                    const disabled = u.status !== 'disabled';
                    if (!disabled || confirm(`${u.name} perderá el acceso al momento. ¿Continuar?`)) void change(u.id, { disabled });
                  }}>
                  {u.status === 'disabled' ? 'Reactivar' : 'Desactivar'}
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      <form onSubmit={invite} className="mt-4 grid items-end gap-3 border-t border-slate-200 pt-4 sm:grid-cols-[1fr_1fr_10rem_auto]">
        <Input label="Nombre" name="name" maxLength={120} required />
        <Input label="Correo" name="email" type="email" required />
        <Select label="Función" name="role" defaultValue="asesor">
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {ROLE_NAMES[r]}
            </option>
          ))}
        </Select>
        <Button type="submit" disabled={busy}>
          Invitar
        </Button>
      </form>
    </Card>
  );
}

function Audit() {
  const [entries, setEntries] = useState<AuditEntry[]>();
  const [end, setEnd] = useState(false);
  const [error, setError] = useState<string>();
  const load = async () => {
    try {
      const last = entries?.at(-1)?.id;
      const page = await api<AuditEntry[]>('GET', `/audit${last ? `?before=${last}` : ''}`);
      setEntries([...(entries ?? []), ...page]);
      setEnd(page.length < 50);
      setError(undefined);
    } catch (e) {
      setError(messageOf(e));
    }
  };
  return (
    <Card title="Registro de actividad">
      <Failure>{error}</Failure>
      {entries && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs text-slate-600">
                <th className="py-2 pr-4 font-medium">Cuándo</th>
                <th className="py-2 pr-4 font-medium">Quién</th>
                <th className="py-2 pr-4 font-medium">Qué</th>
                <th className="py-2 font-medium">Detalle</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id} className="border-b border-slate-100 align-top">
                  <td className="py-2 pr-4 whitespace-nowrap">{when(e.at)}</td>
                  <td className="py-2 pr-4">{e.actorName ?? 'Sistema'}</td>
                  <td className="py-2 pr-4">{e.action}</td>
                  <td className="py-2 text-xs break-all text-slate-600">{JSON.stringify(e.detail)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!end && (
        <Button tone="plain" className="mt-3" onClick={() => void load()}>
          {entries ? 'Ver anteriores' : 'Ver registro'}
        </Button>
      )}
    </Card>
  );
}
