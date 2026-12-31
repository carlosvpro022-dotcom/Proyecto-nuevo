'use client';

import { useResource } from './api';
import { useLive } from './live';

/** Un recurso de la IA, que se vuelve a leer cuando termina algo o cambia la conversación. */
export function useAi<T>(path: string, conversationId?: string) {
  const resource = useResource<T>(path, 30_000);
  useLive((changed) => {
    if (changed === null || changed === (conversationId ?? 'ia')) void resource.reload();
  });
  return resource;
}
