#!/usr/bin/env bash
# Compila el diagnóstico como un .exe suelto para Windows, desde Linux.
#
# Existe para que quien tiene el PC no necesite instalar Rust, Node ni Visual
# Studio para contestar a la pregunta más importante del proyecto: qué funciona
# de verdad en su equipo.
set -euo pipefail
cd "$(dirname "$0")/.."

objetivo=x86_64-pc-windows-gnu
exe=target/$objetivo/release/examples/diagnostico.exe

# El codificador es C++. Enlazado de la forma normal, el programa pide
# `libstdc++-6.dll`, que no existe en un Windows, y ni siquiera arranca. El
# enlazador usa lo primero que encuentra: una carpeta que solo tiene la versión
# estática basta para que la incluya.
estaticas=target/$objetivo/estaticas
mkdir -p "$estaticas"
ln -sf "$(realpath "$(x86_64-w64-mingw32-g++ -print-file-name=libstdc++.a)")" "$estaticas/"
cargo rustc --release --target "$objetivo" -p nexus-windows-host \
  --example diagnostico -- -L "native=$PWD/$estaticas"

if x86_64-w64-mingw32-objdump -p "$exe" | grep -iE 'DLL Name: (lib|.*pthread)'; then
  echo "el .exe depende de bibliotecas que Windows no trae" >&2
  exit 1
fi
ls -l "$exe"
