/**
 * Conexion remota: emparejar un dispositivo nuevo.
 *
 * Aqui se abre el emparejamiento y se ensena el QR. Lo que autoriza al
 * dispositivo no es el QR: es comparar la huella en el aviso que sale cuando el
 * dispositivo pide permiso (ver `App.tsx`).
 */

import { useEffect, useState } from "react";
import QRCode from "qrcode";

import type { HostSummary, PairingView, PermissionProfile } from "../api";
import { Card, Notice, Pill } from "../components/ui";

const PROFILES: { value: PermissionProfile; label: string; detail: string }[] = [
  {
    value: "view_only",
    label: "Solo ver",
    detail: "Ve la pantalla y la informacion del equipo. No puede controlar nada.",
  },
  {
    value: "standard",
    label: "Control completo",
    detail:
      "Raton, teclado, audio, portapapeles y lectura de archivos. Sin administracion del equipo.",
  },
  {
    value: "full",
    label: "Control y administracion",
    detail:
      "Todo lo anterior mas escritura de archivos y bloquear, reiniciar o apagar el equipo.",
  },
];

export function Pairing({
  summary,
  pairing,
  available,
  onGoToDashboard,
  onOpen,
  onCancel,
  busy,
}: {
  summary: HostSummary;
  pairing: PairingView | null;
  /** Si este PC esta conectado al servidor y puede recibir peticiones. */
  available: boolean;
  onGoToDashboard: () => void;
  onOpen: (profile: PermissionProfile, unattended: boolean) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const [profile, setProfile] = useState<PermissionProfile>("standard");
  const [unattended, setUnattended] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [copied, setCopied] = useState(false);
  const link = pairing?.link ?? null;

  // Depende del enlace y no del objeto: el panel recarga sus datos cada pocos
  // segundos y el QR parpadearia. Si falla, queda el boton de copiar.
  useEffect(() => {
    setCopied(false);
    if (!link) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(link, {
      errorCorrectionLevel: "M",
      margin: 1,
      width: 368,
      color: { dark: "#0a0b0d", light: "#ffffff" },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [link]);

  // Cuenta atras hasta la caducidad, recalculada desde el reloj para que no se
  // desvie si la pestana se queda en segundo plano.
  useEffect(() => {
    if (!pairing) {
      setRemaining(0);
      return;
    }
    const tick = () => {
      setRemaining(Math.max(0, Math.ceil((pairing.expiresAtMs - Date.now()) / 1000)));
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [pairing]);

  const expired = pairing !== null && remaining === 0;

  return (
    <div className="stack">
      {!summary.signalingUrl && (
        <Notice tone="warn">
          Configure primero la direccion de su servidor en <em>Configuracion</em>: el
          dispositivo pide permiso a traves de el.
        </Notice>
      )}

      {summary.signalingUrl && !available && (
        <Notice tone="warn">
          Este PC no esta conectado al servidor, asi que no recibira la peticion del
          dispositivo.{" "}
          <button type="button" className="btn" onClick={onGoToDashboard}>
            Ir a Atender sesiones
          </button>
        </Notice>
      )}

      {pairing && !expired ? (
        <Card
          title="Esperando al dispositivo"
          hint="Escanee el codigo con la camara del iPhone o iPad y abra el enlace."
          actions={
            <>
              <Pill tone={remaining < 60 ? "warn" : "accent"}>
                Caduca en{" "}
                <span className="countdown">
                  {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")}
                </span>
              </Pill>
              <button
                type="button"
                className="btn"
                onClick={onCancel}
                disabled={busy}
              >
                Cancelar
              </button>
            </>
          }
        >
          <div className="row" style={{ gap: "var(--space-6)", alignItems: "flex-start" }}>
            <div className="field" style={{ gap: "var(--space-4)", maxWidth: 420 }}>
              <ol style={{ margin: 0, paddingLeft: "1.2em", lineHeight: 1.7 }}>
                <li>Escanee el codigo y abra el enlace en el dispositivo.</li>
                <li>El dispositivo muestra una huella y aqui aparece un aviso.</li>
                <li>Si las dos huellas son identicas, autoricelo en este PC.</li>
              </ol>
              <div>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(pairing.link)
                      .then(() => setCopied(true))
                      .catch(() => setCopied(false))
                  }
                >
                  {copied ? "Enlace copiado" : "Copiar el enlace"}
                </button>
              </div>
              <div className="field__hint">
                Tener el enlace no autoriza a nadie: solo permite pedirlo.
              </div>
            </div>

            {qrDataUrl ? (
              <div className="field" style={{ alignItems: "center" }}>
                <div className="qr">
                  <img src={qrDataUrl} alt="Codigo QR con el enlace de emparejamiento" />
                </div>
                <div className="field__hint">Escanear desde la camara del dispositivo</div>
              </div>
            ) : (
              <Notice>
                No se pudo generar el codigo QR. Copie el enlace y abralo en el
                dispositivo.
              </Notice>
            )}
          </div>
        </Card>
      ) : (
        <Card
          title="Emparejar un dispositivo"
          hint="Elija que podra hacer el dispositivo. Siempre se puede cambiar despues."
        >
          {expired && (
            <Notice tone="warn">
              Se agoto el tiempo sin emparejar ningun dispositivo. Vuelva a empezar.
            </Notice>
          )}

          <div className="grid grid--two" style={{ marginTop: expired ? "var(--space-4)" : 0 }}>
            {PROFILES.map((option) => (
              <label
                key={option.value}
                className="checkbox"
                style={{
                  padding: "var(--space-4)",
                  borderRadius: "var(--radius)",
                  border: `1px solid ${
                    profile === option.value ? "var(--accent)" : "var(--border-subtle)"
                  }`,
                  background:
                    profile === option.value ? "var(--accent-wash)" : "var(--surface-2)",
                }}
              >
                <input
                  type="radio"
                  name="profile"
                  value={option.value}
                  checked={profile === option.value}
                  onChange={() => setProfile(option.value)}
                />
                <span>
                  <span style={{ fontWeight: 560, display: "block" }}>{option.label}</span>
                  <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>
                    {option.detail}
                  </span>
                </span>
              </label>
            ))}
          </div>

          <div style={{ marginTop: "var(--space-5)" }}>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={unattended}
                onChange={(event) => setUnattended(event.target.checked)}
              />
              <span>
                <span style={{ fontWeight: 560, display: "block" }}>
                  Permitir acceso desatendido
                </span>
                <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>
                  El dispositivo podra conectarse sin que nadie acepte la sesion en este
                  PC. Util para acceder de viaje; concedalo solo a un dispositivo que
                  lleve siempre encima y tenga bloqueo de pantalla.
                </span>
              </span>
            </label>
          </div>

          {unattended && (
            <div style={{ marginTop: "var(--space-4)" }}>
              <Notice tone="warn">
                Con acceso desatendido, quien tenga ese dispositivo desbloqueado entra en
                este PC sin pedir permiso. Revoquelo desde <em>Mis dispositivos</em> si lo
                pierde.
              </Notice>
            </div>
          )}

          <div className="row" style={{ marginTop: "var(--space-5)" }}>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => onOpen(profile, unattended)}
              disabled={busy || !summary.signalingUrl}
            >
              Empezar
            </button>
            <span className="field__hint">
              Durante 5 minutos, un dispositivo podra pedir permiso.
            </span>
          </div>
        </Card>
      )}
    </div>
  );
}
