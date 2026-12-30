#!/usr/bin/env bash
# Mueve el ratón y hace clic por una red que pierde paquetes, y mira qué recibe el PC.
#
# Todo corre dentro de una red aparte del núcleo de Linux, con el servidor, el host y
# Chromium de verdad. Los paquetes los tira el propio núcleo, al azar (`iptables`).
#
# Uso: sudo scripts/verificar-raton.sh [chromium]
#   Antes: `vite build` en apps/web-client y compilar el ejemplo `host_de_pruebas`.
set -euo pipefail
cd "$(dirname "$0")/.."

red=nx-raton
limpiar() {
  ip netns pids "$red" 2>/dev/null | xargs -r kill -9 2>/dev/null || true
  ip netns del "$red" 2>/dev/null || true
}
trap limpiar EXIT
limpiar
ip netns add "$red"
en() { ip netns exec "$red" "$@"; }
en ip link set lo up
# Un navegador no ofrece 127.0.0.1 como camino: hace falta otra dirección propia.
en ip link add propia type veth peer name otra
en ip addr add 192.168.77.1/24 dev propia
en ip link set propia up; en ip link set otra up
en ip route add default via 192.168.77.1

en env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy \
  NEXUS_NAVEGADOR="${1:-}" node scripts/verificar-raton.mjs
