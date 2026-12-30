'use client';

import { useEffect, useEffectEvent, useState } from 'react';

type Listener = (conversationId: string | null) => void;
const listeners = new Set<Listener>();
let source: EventSource | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;

/** Una sola conexión por pestaña, compartida por todos los componentes. */
function connect() {
  source = new EventSource('/api/events');
  // Al conectar, o volver a hacerlo, pudo cambiar algo mientras tanto.
  source.onopen = () => listeners.forEach((l) => l(null));
  source.onmessage = (e: MessageEvent<string>) => {
    const { conversationId } = JSON.parse(e.data) as { conversationId: string | null };
    listeners.forEach((l) => l(conversationId));
  };
  source.onerror = () => {
    // El navegador reintenta los cortes; un rechazo (sesión caducada) lo cierra.
    if (source?.readyState !== EventSource.CLOSED) return;
    clearTimeout(retry);
    retry = setTimeout(() => listeners.size && connect(), 5_000);
  };
}

/** Avisa de qué conversación cambió; `null` significa «cualquiera». */
export function useLive(onChange: Listener): void {
  const handler = useEffectEvent(onChange);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: string | null | undefined;
    // Un mismo mensaje provoca varios avisos seguidos: se atienden juntos.
    const listener: Listener = (id) => {
      pending = pending === undefined || pending === id ? id : null;
      timer ??= setTimeout(() => {
        const value = pending ?? null;
        timer = pending = undefined;
        handler(value);
      }, 120);
    };
    listeners.add(listener);
    if (listeners.size === 1) connect();
    return () => {
      clearTimeout(timer);
      listeners.delete(listener);
      if (listeners.size) return;
      clearTimeout(retry);
      source?.close();
    };
  }, []);
}

/** La hora, puesta al día cada 20 segundos: para mostrar cuánto queda de la ventana de 24 h. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 20_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
