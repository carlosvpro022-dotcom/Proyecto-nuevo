#!/usr/bin/env bash
# Prepara, desde Linux, una carpeta para probar NEXUS REMOTE en un PC con Windows
# sin instalar nada: la aplicación, el servidor, la página y un arranque de doble
# clic. Deja el .zip en `target/`.
#
# `iniciar.bat` es para probar en el propio PC, sin nada abierto. Los
# `*-servidor.bat` montan el acceso desde fuera: `docs/deployment/en-el-mismo-pc.md`.
set -euo pipefail
cd "$(dirname "$0")/.."

objetivo=x86_64-pc-windows-gnu
# Caddy es lo que da a internet: al subir de versión, copie también su suma, del
# `checksums.txt` de la misma publicación.
caddy=2.11.9
caddy_sha512=98753d5d42650383d00619ac70917a217141f9e92314185bf6c1b8b439cfcfdf8393da0ebb4675c8cb3b23d29a19aabe99dc5aca64fa1bfc3a1ba22509b06871
salida=target/$objetivo/release
carpeta=target/NexusRemote-prueba

(cd apps/windows-host && npx --no-install vite build)
(cd apps/web-client && npm run build)

# Ver `compilar-diagnostico-windows.sh`: el codificador es C++ y su biblioteca
# tiene que ir dentro del .exe.
estaticas=target/$objetivo/estaticas
mkdir -p "$estaticas"
ln -sf "$(realpath "$(x86_64-w64-mingw32-g++ -print-file-name=libstdc++.a)")" "$estaticas/"

# `custom-protocol` es lo que hace que el panel vaya dentro del programa. Sin él,
# la ventana intentaría abrir el servidor de desarrollo.
cargo rustc --release --target "$objetivo" -p nexus-windows-host --bin nexus-host \
  --features tauri/custom-protocol -- -L "native=$PWD/$estaticas"
cargo build --release --target "$objetivo" -p nexus-signaling
./scripts/compilar-diagnostico-windows.sh

for exe in nexus-host.exe nexus-signaling.exe; do
  if x86_64-w64-mingw32-objdump -p "$salida/$exe" | grep -iE 'DLL Name: (lib|.*pthread)'; then
    echo "$exe depende de bibliotecas que Windows no trae" >&2
    exit 1
  fi
done

descarga=target/caddy_${caddy}_windows_amd64.zip
[ -f "$descarga" ] || curl -fsSL -o "$descarga" \
  "https://github.com/caddyserver/caddy/releases/download/v$caddy/$(basename "$descarga")"
echo "$caddy_sha512  $descarga" | sha512sum -c -

rm -rf "$carpeta" "$carpeta.zip"
mkdir -p "$carpeta"
cp "$salida"/{nexus-host.exe,nexus-signaling.exe,WebView2Loader.dll} "$carpeta/"
cp "$salida/examples/diagnostico.exe" "$carpeta/nexus-diagnostico.exe"
cp -r apps/web-client/dist "$carpeta/web"
unzip -qo "$descarga" caddy.exe -d "$carpeta"
unzip -qp "$descarga" LICENSE > "$carpeta/caddy-LICENSE.txt"
# Windows exige fin de línea CRLF en los .bat.
for archivo in infrastructure/windows/*; do
  sed 's/$/\r/' "$archivo" > "$carpeta/$(basename "$archivo")"
done
(cd target && zip -qr NexusRemote-prueba.zip NexusRemote-prueba)
ls -l "$carpeta" "$carpeta.zip"
