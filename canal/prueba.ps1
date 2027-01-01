$ErrorActionPreference = 'Continue'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Esto solo se ejecuta en GitHub' }
"Usuario: $(whoami)"
$mal = 0
for ($i=0; $i -lt 20; $i++) { $t = .\canal\tuberia.exe 2>&1 | Out-String; if ($LASTEXITCODE -ne 0) { $mal++; $t } elseif ($i -eq 0) { $t } }
"veces que falla de 20: $mal"
exit 0
