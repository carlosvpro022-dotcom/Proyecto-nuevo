#!/bin/sh
# Genera la configuracion de Coturn sustituyendo las variables de entorno y
# arranca el servidor.
#
# Se comprueba lo imprescindible antes de arrancar: un Coturn con el secreto
# vacio aceptaria cualquier credencial.
set -eu

: "${NEXUS_TURN_SHARED_SECRET:?falta NEXUS_TURN_SHARED_SECRET}"
: "${NEXUS_DOMAIN:?falta NEXUS_DOMAIN}"
: "${NEXUS_TURN_MIN_PORT:=49160}"
: "${NEXUS_TURN_MAX_PORT:=49200}"
: "${NEXUS_EXTERNAL_IP:=}"

if [ "${#NEXUS_TURN_SHARED_SECRET}" -lt 32 ]; then
  echo "error: NEXUS_TURN_SHARED_SECRET debe tener al menos 32 caracteres." >&2
  echo "       Genere uno con: openssl rand -base64 48" >&2
  exit 1
fi

# Los certificados que obtuvo Caddy, para el TURN sobre TLS del 5349. La primera
# vez Caddy tarda un poco en conseguirlos, asi que se le espera.
CERTS=/run/turn-certs
mkdir -p "$CERTS"
espera=0
while :; do
  crt=$(ls -t /certs/caddy/certificates/*/"${NEXUS_DOMAIN}/${NEXUS_DOMAIN}.crt" 2>/dev/null | head -1)
  [ -n "$crt" ] && [ -r "${crt%.crt}.key" ] && break
  if [ "$espera" -ge 90 ]; then
    crt=""
    break
  fi
  sleep 3
  espera=$((espera + 3))
done
if [ -n "$crt" ]; then
  cp "$crt" "$CERTS/fullchain.pem"
  cp "${crt%.crt}.key" "$CERTS/privkey.pem"
  chmod 600 "$CERTS/privkey.pem"
  chown -R nobody:nogroup "$CERTS"
  echo "coturn: certificado de ${NEXUS_DOMAIN} preparado"
else
  echo "aviso: Caddy no tiene certificado para ${NEXUS_DOMAIN}." >&2
  echo "       TURN funcionara en el 3478, pero NO en el 5349 (TLS)." >&2
  echo "       Cuando Caddy lo tenga: docker compose restart coturn" >&2
fi

TEMPLATE=/etc/coturn/turnserver.conf.template
OUTPUT=/tmp/turnserver.conf

# Sustitucion acotada a las variables conocidas, para no tocar nada mas del
# archivo por accidente.
sed \
  -e "s|\${NEXUS_TURN_SHARED_SECRET}|${NEXUS_TURN_SHARED_SECRET}|g" \
  -e "s|\${NEXUS_DOMAIN}|${NEXUS_DOMAIN}|g" \
  -e "s|\${NEXUS_TURN_MIN_PORT}|${NEXUS_TURN_MIN_PORT}|g" \
  -e "s|\${NEXUS_TURN_MAX_PORT}|${NEXUS_TURN_MAX_PORT}|g" \
  -e "s|\${NEXUS_EXTERNAL_IP}|${NEXUS_EXTERNAL_IP}|g" \
  "$TEMPLATE" > "$OUTPUT"

# Si no hay IP externa configurada se quita la linea, en lugar de dejarla vacia
# (Coturn la rechazaria).
if [ -z "${NEXUS_EXTERNAL_IP}" ]; then
  sed -i '/^external-ip=$/d' "$OUTPUT"
fi

echo "coturn: configuracion generada para ${NEXUS_DOMAIN}"
exec turnserver -c "$OUTPUT" --no-cli
