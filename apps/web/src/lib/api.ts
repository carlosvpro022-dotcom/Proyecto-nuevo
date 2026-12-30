'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

let refreshing: Promise<boolean> | null = null;
/** Una sola renovación aunque fallen varias peticiones a la vez. */
function refresh(): Promise<boolean> {
  refreshing ??= fetch('/api/auth/refresh', { method: 'POST' })
    .then((r) => r.ok, () => false)
    .finally(() => (refreshing = null));
  return refreshing;
}

export async function api<T = void>(method: string, path: string, body?: unknown): Promise<T> {
  const bytes = body instanceof Blob;
  const send = () =>
    fetch(`/api${path}`, {
      method,
      ...(bytes ? { headers: { 'content-type': 'application/octet-stream' }, body } : body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    }).catch(() => {
      throw new ApiError('No hay conexión con el servidor', 0);
    });

  let res = await send();
  const ownError = ['/auth/login', '/auth/invitation', '/auth/logout'].includes(path);
  if (res.status === 401 && !ownError && (await refresh())) res = await send();

  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* Un intermediario respondió algo que no es de la API. */
  }
  if (res.ok) return data as T;
  const error = (data ?? {}) as { message?: string; code?: string };
  throw new ApiError(res.status < 500 && error.message ? error.message : 'El servidor no está disponible', res.status, error.code);
}

export function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : 'Algo falló');

/** Lee un recurso y, si se indica, lo vuelve a leer cada `everyMs`. */
export function useResource<T>(path: string, everyMs?: number) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const turn = ++latest.current;
    try {
      const next = await api<T>('GET', path);
      if (turn !== latest.current) return;
      setData(next);
      setError(undefined);
    } catch (e) {
      if (turn === latest.current) setError(messageOf(e));
    }
  }, [path]);

  useEffect(() => {
    const first = setTimeout(() => void reload(), 0);
    const timer = everyMs ? setInterval(() => document.visibilityState === 'visible' && void reload(), everyMs) : undefined;
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [reload, everyMs]);

  return { data, error, reload };
}

/** Ejecuta una acción, bloquea el doble clic y recoge el error. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (work: () => Promise<unknown>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(undefined);
    try {
      await work();
      return true;
    } catch (e) {
      setError(messageOf(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}
