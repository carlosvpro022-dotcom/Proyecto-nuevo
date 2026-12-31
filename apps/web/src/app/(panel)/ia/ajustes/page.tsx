'use client';

import { AI_MODELS, AI_REASONS, usdText, type AiSettings } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { Sections } from '@/components/secciones';
import { Button, Card, Failure, Input, Select } from '@/components/ui';
import { api, field, useAction } from '@/lib/api';
import { useAi } from '@/lib/ia';
import { useUser } from '@/lib/user';

export default function AiSettingsPage() {
  const role = useUser().role;
  if (role === 'asesor') return <Failure>Esto lo lleva el propietario.</Failure>;
  return <Settings owner={role === 'propietario'} />;
}

function Settings({ owner }: { owner: boolean }) {
  const { data: s, error, reload } = useAi<AiSettings>('/ai/settings');
  return (
    <div className="space-y-6">
      <Sections area="Inteligencia artificial" />
      <h1 className="text-2xl font-semibold">Ajustes de la inteligencia artificial</h1>
      <Failure>{error}</Failure>
      {s && (
        <Card>
          <Form saved={s} owner={owner} onSaved={() => void reload()} />
        </Card>
      )}
    </div>
  );
}

function Form({ saved: s, owner, onSaved }: { saved: AiSettings; owner: boolean; onSaved: () => void }) {
  const { busy, error, run } = useAction();
  const [done, setDone] = useState(false);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setDone(false);
    void run(async () => {
      const cap = field(form, 'cap');
      await api('PUT', '/ai/settings', {
        enabled: form.has('enabled'), model: field(form, 'model'), autoDraft: form.has('autoDraft'), autoAnalysis: form.has('autoAnalysis'), monthlyCapUsd: cap ? Number(cap) : null,
      });
      setDone(true);
      onSaved();
    });
  }
  const box = (name: string, label: string, checked: boolean) => (
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" name={name} defaultChecked={checked} className="mt-1" />
      {label}
    </label>
  );
  return (
    <form onSubmit={submit}>
      <fieldset disabled={!owner} className="max-w-xl space-y-4">
        <p className="text-sm">
          Cuenta de Anthropic: <strong>{s.connected ? 'conectada' : 'sin conectar'}</strong>.{!s.connected && ' La credencial se pone en el servidor, nunca aquí.'}
          {s.unavailable && s.unavailable !== 'sin_conectar' && ` ${AI_REASONS[s.unavailable]}.`}
        </p>
        <Input
          label="Tope mensual en dólares"
          name="cap"
          type="number"
          min={1}
          max={10000}
          step={1}
          defaultValue={s.monthlyCapUsd ?? ''}
          hint={`Al llegar, la IA se detiene hasta el mes siguiente y se sigue atendiendo a mano. Este mes: ${usdText(s.spentMicros)}.`}
        />
        <Select label="Modelo" name="model" defaultValue={s.model}>
          {Object.entries(AI_MODELS).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </Select>
        {box('autoAnalysis', 'Resumir y clasificar cada conversación cuando escribe el cliente', s.autoAnalysis)}
        {box('autoDraft', 'Preparar un borrador cuando escribe el cliente, si no lo ha hecho ya una regla', s.autoDraft)}
        {box('enabled', 'Inteligencia artificial encendida', s.enabled)}
        <Failure>{error}</Failure>
        {owner ? (
          <div className="flex items-center gap-3">
            <Button type="submit" disabled={busy}>
              Guardar
            </Button>
            {done && !busy && (
              <span role="status" className="text-sm text-green-800">
                Guardado
              </span>
            )}
          </div>
        ) : (
          <p className="text-sm">Solo el propietario puede cambiarlo.</p>
        )}
        <p className="text-xs text-slate-600">
          A Anthropic se le envían los últimos mensajes de la conversación y el conocimiento del negocio. Antes se quitan los correos, teléfonos, documentos y tarjetas que se reconocen; el nombre de la ficha y su teléfono no se envían.
        </p>
      </fieldset>
    </form>
  );
}
