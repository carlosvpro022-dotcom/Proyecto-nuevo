'use client';

import type { Task } from '@nexus/contracts';
import { useState } from 'react';
import { NewTask, TaskItem } from '@/components/crm/tareas';
import { Sections } from '@/components/secciones';
import { Card, Failure, Select } from '@/components/ui';
import { useCrm } from '@/lib/crm';

export default function TasksPage() {
  const [show, setShow] = useState('open');
  const [everyone, setEveryone] = useState(false);
  const { data, error, reload } = useCrm<Task[]>(`/tasks?show=${show}&everyone=${everyone}`, 60_000);
  return (
    <div className="space-y-6">
      <Sections area="CRM y ventas" />
      <h1 className="text-2xl font-semibold">Tareas</h1>
      <Card title="Nueva tarea">
        <NewTask onDone={() => void reload()} />
      </Card>
      <div className="flex flex-wrap items-end gap-4">
        <Select label="Ver" value={show} onChange={(e) => setShow(e.target.value)}>
          <option value="open">Pendientes</option>
          <option value="done">Hechas</option>
        </Select>
        <label className="flex items-center gap-2 pb-2 text-sm">
          <input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} />
          También las de otras personas
        </label>
      </div>
      <Failure>{error}</Failure>
      {data?.length === 0 && <p className="text-sm text-slate-600">No hay tareas que mostrar.</p>}
      <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white empty:hidden">
        {data?.map((t) => (
          <TaskItem key={t.id} task={t} onChange={() => void reload()} />
        ))}
      </ul>
    </div>
  );
}
