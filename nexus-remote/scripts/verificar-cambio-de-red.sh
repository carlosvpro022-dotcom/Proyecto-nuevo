#!/usr/bin/env bash
# Cambia de red a mitad de sesión, como un teléfono que sale de casa.
#
#   teléfono ─┬─ wifi  10.1.0.2 ── 10.1.0.1 ─┬─ PC 10.9.0.1
#             └─ datos 10.2.0.2 ── 10.2.0.1 ─┘
#
# Son dos redes del núcleo de Linux, con el servidor, el host y Chromium de verdad.
# Las dos conexiones del teléfono se quitan y se ponen durante la prueba: al irse una
# desaparece su dirección, y nada de lo que iba por ella se entera.
#
# Uso: sudo scripts/verificar-cambio-de-red.sh [chromium] [cambios|pausa]
#   cambios: cambiar de red, quedarse sin ella y que alguien corte en el PC.
#   pausa: el teléfono para la página más tiempo del que espera el PC, y vuelve.
#   Antes: `vite build` en apps/web-client y compilar el ejemplo `host_de_pruebas`.
#   Con NEXUS_REGISTRO=archivo guarda ahí lo que va diciendo el host.
set -euo pipefail
cd "$(dirname "$0")/.."

caso=${2:-cambios} pc=nx-pc-${2:-cambios} tel=nx-tel-${2:-cambios}
trabajo=$(mktemp -d)
limpiar() {
  for r in "$pc" "$tel"; do
    ip netns pids "$r" 2>/dev/null | xargs -r kill -9 2>/dev/null || true
    ip netns del "$r" 2>/dev/null || true
  done
  rm -rf "$trabajo"
}
trap limpiar EXIT
limpiar; mkdir -p "$trabajo"

for r in "$pc" "$tel"; do ip netns add "$r"; ip -n "$r" link set lo up; done
ip -n "$pc" addr add 10.9.0.1/32 dev lo
n=1
for camino in wifi datos; do
  ip link add "$camino" netns "$tel" type veth peer name "$camino" netns "$pc"
  ip -n "$pc" addr add "10.$n.0.1/24" dev "$camino"
  ip -n "$pc" link set "$camino" up
  n=$((n + 1))
done

# WebRTC escucha también mDNS, y sin una ruta para eso no arranca.
ip -n "$pc" route add 224.0.0.0/4 dev lo

if [ -n "${1:-}" ]; then navegador=$(realpath "$1"); else
  navegador=$(NODE_PATH=/opt/node22/lib/node_modules node -p "require('playwright').chromium.executablePath()")
fi
printf '#!/bin/sh\nexec ip netns exec %s "%s" "$@"\n' "$tel" "$navegador" > "$trabajo/navegador"
chmod +x "$trabajo/navegador"
ip netns exec "$pc" env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy \
  NEXUS_NAVEGADOR="$trabajo/navegador" node scripts/verificar-cambio-de-red.mjs "$tel" "$caso"
