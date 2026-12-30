'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { ConversationView } from '@/components/atencion/conversacion';
import { ConversationList } from '@/components/atencion/lista';
import { Sections } from '@/components/atencion/secciones';

export default function ConversationsPage() {
  return (
    <Suspense>
      <Conversations />
    </Suspense>
  );
}

function Conversations() {
  const router = useRouter();
  const selected = useSearchParams().get('c');
  // En pantallas estrechas se ve la lista o la conversación, no las dos.
  return (
    <div className="flex h-full flex-col">
      <Sections />
      <div className="flex min-h-0 flex-1">
        <div className={`min-h-0 w-full flex-col border-r border-slate-200 bg-white lg:flex lg:w-80 lg:shrink-0 ${selected ? 'hidden' : 'flex'}`}>
          <ConversationList selected={selected} onSelect={(id) => router.push(`/atencion?c=${id}`)} />
        </div>
        <div className={`min-w-0 flex-1 lg:block ${selected ? 'block' : 'hidden'}`}>
          {selected ? (
            <ConversationView key={selected} id={selected} onBack={() => router.push('/atencion')} />
          ) : (
            <p className="p-8 text-center text-sm text-slate-600">Elige una conversación.</p>
          )}
        </div>
      </div>
    </div>
  );
}
