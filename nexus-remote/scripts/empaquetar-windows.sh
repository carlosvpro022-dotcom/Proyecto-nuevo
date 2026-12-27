#!/usr/bin/env bash
# Prepara, desde Linux, una carpeta para probar NEXUS REMOTE en un PC con Windows
# sin instalar nada: la aplicación, el servidor, la página y un arranque de doble
# clic. Deja el .zip en `target/`.
#
# Es para probar en el propio PC. El servidor escucha solo en 127.0.0.1, así que
# desde otro dispositivo no se llega a él: para eso está `docs/deployment/`.
set -euo pipefail
cd "$(dirname "$0")/.."

objetivo=x86_64-pc-windows-gnu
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

rm -rf "$carpeta" "$carpeta.zip"
mkdir -p "$carpeta"
cp "$salida"/{nexus-host.exe,nexus-signaling.exe,WebView2Loader.dll} "$carpeta/"
cp "$salida/examples/diagnostico.exe" "$carpeta/nexus-diagnostico.exe"
cp -r apps/web-client/dist "$carpeta/web"
# Windows exige fin de línea CRLF en los .bat.
sed 's/$/\r/' infrastructure/windows/iniciar.bat > "$carpeta/iniciar.bat"
sed 's/$/\r/' infrastructure/windows/LEAME.txt > "$carpeta/LEAME.txt"
(cd target && zip -qr NexusRemote-prueba.zip NexusRemote-prueba)
ls -l "$carpeta" "$carpeta.zip"
