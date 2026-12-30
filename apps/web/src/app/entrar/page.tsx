'use client';

import type { Me } from '@nexus/contracts';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button, Centered, Failure, Input } from '@/components/ui';
import { api, ApiError, messageOf, useAction } from '@/lib/api';

type Step = 'loading' | 'password' | 'mfa_verify' | 'mfa_enroll';
interface Factor {
  factorId: string;
  qrCode: string;
  secret: string;
}

export default function LoginPage() {
  const router = useRouter();
  const [step, setStep] = useState<Step>('loading');
  const [factor, setFactor] = useState<Factor>();
  const [failure, setFailure] = useState<string>();
  const { busy, error, run } = useAction();

  const advance = useCallback(async () => {
    const { session } = await api<Me>('GET', '/auth/me');
    if (session === 'complete') return router.replace('/aprobaciones');
    if (session === 'mfa_enroll') setFactor(await api<Factor>('POST', '/auth/mfa/enroll'));
    setStep(session);
  }, [router]);

  useEffect(() => {
    const start = setTimeout(() => {
      advance().catch((e: unknown) => {
        if (!(e instanceof ApiError && e.status === 401)) setFailure(messageOf(e));
        setStep('password');
      });
    }, 0);
    return () => clearTimeout(start);
  }, [advance]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setFailure(undefined);
    void run(async () => {
      if (step === 'password') {
        await api('POST', '/auth/login', { email: form.get('email'), password: form.get('password') });
      } else {
        await api('POST', '/auth/mfa/verify', { code: form.get('code'), ...(factor ? { factorId: factor.factorId } : {}) });
      }
      await advance();
    });
  }

  if (step === 'loading') return <Centered title="Entrar">{<p role="status">Cargando…</p>}</Centered>;

  const code = (
    <Input key="code" label="Código de 6 cifras" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required autoFocus />
  );
  return (
    <Centered title={step === 'password' ? 'Entrar' : step === 'mfa_verify' ? 'Doble factor' : 'Protege tu cuenta'}>
      <form key={step} onSubmit={submit} className="space-y-4">
        {step === 'password' && (
          <>
            <Input label="Correo" name="email" type="email" autoComplete="username" required autoFocus />
            <Input label="Contraseña" name="password" type="password" autoComplete="current-password" required />
          </>
        )}
        {step === 'mfa_verify' && (
          <>
            <p className="text-sm text-slate-700">Escribe el código que muestra tu aplicación de autenticación.</p>
            {code}
          </>
        )}
        {step === 'mfa_enroll' && factor && (
          <>
            <p className="text-sm text-slate-700">
              Tu función requiere doble factor. Escanea este código con una aplicación de autenticación y escribe las 6 cifras que muestre.
            </p>
            {/* eslint-disable-next-line @next/next/no-img-element -- imagen incrustada, sin archivo que optimizar */}
            <img src={factor.qrCode} alt="Código QR para la aplicación de autenticación" className="mx-auto size-44 bg-white p-2" />
            <details className="text-sm text-slate-700">
              <summary className="cursor-pointer">No puedo escanearlo</summary>
              <p className="mt-1">Escribe esta clave en la aplicación:</p>
              <code data-testid="clave-totp" className="break-all">
                {factor.secret}
              </code>
            </details>
            {code}
          </>
        )}
        <Failure>{error ?? failure}</Failure>
        <Button type="submit" className="w-full" disabled={busy}>
          {step === 'password' ? 'Entrar' : 'Comprobar'}
        </Button>
        {step !== 'password' && (
          <Button
            tone="plain"
            className="w-full"
            onClick={() =>
              void run(async () => {
                await api('POST', '/auth/logout');
                setFactor(undefined);
                setStep('password');
              })
            }
          >
            Usar otra cuenta
          </Button>
        )}
      </form>
    </Centered>
  );
}
