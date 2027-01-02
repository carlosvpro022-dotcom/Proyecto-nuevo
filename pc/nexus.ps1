# Maneja Nexus en este equipo. Uso: nexus.cmd orden
param([string]$Orden = 'ayuda', [string]$Uno, [string]$Dos)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$claves = Join-Path $PSScriptRoot 'nexus.env'

function Invoke-Docker {
  # Docker escribe su progreso como si fueran errores: solo cuenta el código de salida.
  $ErrorActionPreference = 'Continue'
  & docker @args
  if ($LASTEXITCODE -ne 0) { throw "Docker no pudo terminar: docker $($args[0])" }
}
function Invoke-Compose {
  $perfil = @()
  if (Select-String -LiteralPath $claves -Pattern '^TUNEL_TOKEN=.' -Quiet) { $perfil = @('--profile', 'internet') }
  Invoke-Docker compose --env-file nexus.env @perfil @args
}
function Build-Images {
  foreach ($parte in 'servidor', 'web', 'copias') { Invoke-Docker build --target $parte -t "nexus-$parte" .. }
}
function Initialize-Nexus {
  New-Item -ItemType Directory -Force copias | Out-Null
  Build-Images
  if (-not (Test-Path -LiteralPath $claves)) {
    # Con datos y sin sus claves, unas nuevas no los abririan.
    if (docker volume ls -q --filter name=nexus-pc_datos) { throw 'Hay datos de una instalacion anterior, pero falta su nexus.env. Recuperalo antes de seguir' }
    Invoke-Docker run --rm --user 0 -v "${PSScriptRoot}:/pc" nexus-servidor node apps/server/dist/cli/claves.js /pc/nexus.env
  }
}
function Start-Nexus {
  Invoke-Compose up -d --wait --remove-orphans api worker web copias
  if (Select-String -LiteralPath $claves -Pattern '^TUNEL_TOKEN=.' -Quiet) { Invoke-Compose up -d tunel }
  Write-Host 'Nexus en marcha: http://localhost:3000'
}

try {
  if (-not (Get-Command docker -ErrorAction Ignore)) { throw 'Falta Docker Desktop. Los pasos estan en docs/16-nexus-en-un-pc.md' }
  if ($Orden -notin 'preparar', 'instalar', 'ayuda' -and -not (Test-Path -LiteralPath $claves)) { throw 'Primero: nexus.cmd instalar' }
  switch ($Orden) {
    'preparar' { Initialize-Nexus }
    'instalar' {
      Initialize-Nexus
      Start-Nexus
    }
    'iniciar' { Start-Nexus }
    'parar' { Invoke-Compose stop }
    'actualizar' {
      # Si la copia falla, no se toca nada.
      Invoke-Compose exec -T copias node apps/server/dist/cli/copia.js
      Build-Images
      Start-Nexus
    }
    'propietario' { Invoke-Compose exec -T api node apps/server/dist/cli/create-owner.js $Uno $Dos }
    'copia' { Invoke-Compose exec -T copias node apps/server/dist/cli/copia.js }
    'restaurar' {
      # Solo sobre una base de datos vacia: la propia restauracion lo comprueba.
      Invoke-Compose up -d --wait postgres auth storage
      $desde = $Uno
      if ($Uno -and (Test-Path -LiteralPath (Join-Path 'copias' $Uno))) { $desde = "/copias/$Uno" }
      Invoke-Compose run --rm --no-deps copias node apps/server/dist/cli/restaurar.js $desde
      Start-Nexus
    }
    'estado' { Invoke-Compose ps }
    'registro' { Invoke-Compose logs --tail 100 api worker web copias }
    default {
      Write-Host @'
nexus.cmd instalar                       la primera vez: construye, crea las claves y arranca
nexus.cmd propietario correo "Nombre"    da el enlace de acceso del propietario
nexus.cmd iniciar | parar | estado | registro
nexus.cmd copia                          hace una copia ahora (ya hay una al dia)
nexus.cmd preparar                       construye y crea las claves, sin arrancar
nexus.cmd restaurar copia-...            en un equipo nuevo, despues de preparar
nexus.cmd actualizar                     copia y pasa a la version de esta carpeta
'@
    }
  }
} catch {
  Write-Host "No se pudo. $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
