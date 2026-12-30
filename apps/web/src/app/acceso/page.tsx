'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { Button, Centered, Failure, Input } from '@/components/ui';
import { api, useAction } from '@/lib/api';

/** Destino de los enlaces de invitación y de recuperación de acceso. */
export default function AccessPage() {
  const router = useRouter();
  const [link, setLink] = useState<{ type: string; token: string } | null>();
  const { busy, error, run } = useAction();

  useEffect(() => {
    const read = setTimeout(() => {
      const params = new URLSearchParams(location.hash.slice(1));
      const [type, token] = [params.get('tipo'), params.get('clave')];
      setLink(type && token ? { type, token } : null);
      // La clave no se queda en el historial.
      history.replaceState(null, '', location.pathname);
    }, 0);
    return () => clearTimeout(read);
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      if (form.get('password') !== form.get('repeat')) throw new Error('Las contraseñas no coinciden');
      await api('POST', '/auth/invitation', { ...link, password: form.get('password') });
      router.replace('/entrar');
    });
  }

  return (
    <Centered title="Crea tu contraseña">
      {link === null && <Failure>El enlace está incompleto. Pide otro al propietario.</Failure>}
      {link && (
        <form onSubmit={submit} className="space-y-4">
          <Input label="Contraseña" name="password" type="password" autoComplete="new-password" minLength={12} maxLength={72} required hint="Al menos 12 caracteres." />
          <Input label="Repite la contraseña" name="repeat" type="password" autoComplete="new-password" minLength={12} maxLength={72} required />
          <Failure>{error}</Failure>
          <Button type="submit" className="w-full" disabled={busy}>
            Guardar y continuar
          </Button>
        </form>
      )}
    </Centered>
  );
}
