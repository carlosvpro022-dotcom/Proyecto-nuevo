$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
& .\programas\tuberia.exe --test-threads=1
if ($LASTEXITCODE) { 'MAL tuberia' }
& .\canal\verificar-servicios.ps1 -Programas .\programas
