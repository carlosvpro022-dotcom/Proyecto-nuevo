#!/usr/bin/env bash
# Estrecha la red a mitad de una sesión y mira qué pasa con la imagen.
#
# Todo corre dentro de una red aparte del núcleo de Linux, con el servidor, el host y
# Chromium de verdad. El límite lo pone el propio núcleo (`tc`): lo que no cabe hace
# cola, y si la cola se llena se pierde, como en un router.
#
# Uso: sudo scripts/verificar-red-lenta.sh [chromium]
#   Antes: `vite build` en apps/web-client y compilar el ejemplo `host_de_pruebas`.
#   Con NEXUS_REGISTRO=archivo guarda ahí lo que va diciendo el host.
set -euo pipefail
cd "$(dirname "$0")/.."

red=nx-lenta
limpiar() {
  ip netns pids "$red" 2>/dev/null | xargs -r kill -9 2>/dev/null || true
  ip netns del "$red" 2>/dev/null || true
}
trap limpiar EXIT
limpiar
ip netns add "$red"
en() { ip netns exec "$red" "$@"; }
en ip link set lo mtu 1500 up
# Un navegador no ofrece 127.0.0.1 como camino: hace falta otra dirección propia.
en ip link add propia type veth peer name otra
en ip addr add 192.168.77.1/24 dev propia
en ip link set propia up; en ip link set otra up
en ip route add default via 192.168.77.1

en env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy \
  NEXUS_NAVEGADOR="${1:-}" node scripts/verificar-red-lenta.mjs
