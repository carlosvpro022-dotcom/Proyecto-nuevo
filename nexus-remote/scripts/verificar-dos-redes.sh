#!/usr/bin/env bash
# Repite `verificar-servidor-en-casa.mjs` con el teléfono en otra red.
#
#   móvil 10.0.0.2 ── router del operador ── "internet" ── router de casa ── PC 192.168.1.50
#                     203.0.113.20                         203.0.113.10
#
# Son redes separadas del núcleo de Linux, con sus routers de verdad (nftables o
# iptables): el de casa solo deja entrar TCP 80 y 443 y UDP 51820, reenviados al
# PC; el del operador no deja entrar nada y cambia el puerto de cada conexión al
# azar, como hace una red móvil. Ningún extremo alcanza la dirección privada del
# otro, que es lo que una prueba en una sola máquina nunca enseña.
#
# Uso: sudo scripts/verificar-dos-redes.sh <pwsh> <caddy> <chromium>
set -euo pipefail
cd "$(dirname "$0")/.."
[ $# -eq 3 ] || { sed -n 's/^# Uso: /uso: /p' "$0"; exit 2; }
pwsh=$(realpath "$1") caddy=$(realpath "$2") navegador=$(realpath "$3")

redes=(nx-casa nx-rcasa nx-rmovil nx-movil)
trabajo=$(mktemp -d)
limpiar() {
  for r in "${redes[@]}"; do
    ip netns pids "$r" 2>/dev/null | xargs -r kill -9 2>/dev/null || true
    ip netns del "$r" 2>/dev/null || true
    rm -rf "/etc/netns/$r"
  done
  rm -rf "$trabajo"
}
trap limpiar EXIT
limpiar; mkdir -p "$trabajo"

en() { ip netns exec "$@"; }
for r in "${redes[@]}"; do ip netns add "$r"; en "$r" ip link set lo up; done

unir() { # red1 interfaz1 ip1  red2 interfaz2 ip2
  ip link add "$2" netns "$1" type veth peer name "$5" netns "$4"
  en "$1" ip addr add "$3/24" dev "$2"; en "$1" ip link set "$2" up
  en "$4" ip addr add "$6/24" dev "$5"; en "$4" ip link set "$5" up
}
unir nx-casa   lan 192.168.1.50 nx-rcasa  lan 192.168.1.1
unir nx-movil  lan 10.0.0.2     nx-rmovil lan 10.0.0.1
unir nx-rcasa  wan 203.0.113.10 nx-rmovil wan 203.0.113.20
en nx-casa ip route add default via 192.168.1.1
en nx-movil ip route add default via 10.0.0.1

for r in nx-rcasa nx-rmovil; do
  en "$r" sysctl -qw net.ipv4.ip_forward=1
  en "$r" iptables -P FORWARD DROP
  en "$r" iptables -A FORWARD -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  en "$r" iptables -A FORWARD -i lan -o wan -j ACCEPT
  en "$r" iptables -t nat -A POSTROUTING -o wan -j MASQUERADE --random-fully
done
for regla in "tcp 80" "tcp 443" "udp 51820"; do
  read -r proto puerto <<< "$regla"
  en nx-rcasa iptables -t nat -A PREROUTING -i wan -p "$proto" --dport "$puerto" -j DNAT --to 192.168.1.50
  en nx-rcasa iptables -A FORWARD -i wan -p "$proto" -d 192.168.1.50 --dport "$puerto" -j ACCEPT
done

for r in nx-casa nx-movil; do
  mkdir -p "/etc/netns/$r"
  printf '127.0.0.1 localhost\n203.0.113.10 casa.test\n' > "/etc/netns/$r/hosts"
done
if en nx-movil ping -c1 -W1 192.168.1.50 >/dev/null 2>&1; then
  echo "las redes no están separadas" >&2; exit 1
fi

printf '#!/bin/sh\nexec ip netns exec nx-movil "%s" "$@"\n' "$navegador" > "$trabajo/navegador"
chmod +x "$trabajo/navegador"
en nx-casa env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy \
  NEXUS_NAVEGADOR="$trabajo/navegador" POWERSHELL_TELEMETRY_OPTOUT=1 \
  node scripts/verificar-servidor-en-casa.mjs "$pwsh" "$caddy"
