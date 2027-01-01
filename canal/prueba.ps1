$ErrorActionPreference = 'Continue'
"Usuario: $(whoami)"
& .\canal\verificar-servicios.ps1 -Programas .\programas
