$ErrorActionPreference = 'Continue'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Esto solo se ejecuta en GitHub' }
"Usuario: $(whoami)"
foreach ($p in @(@('tuberia',10), @('agente',5), @('enlace',10))) {
  $mal = 0
  for ($i=0; $i -lt $p[1]; $i++) { $t = & ".\canal\$($p[0]).exe" --nocapture 2>&1 | Out-String; if ($LASTEXITCODE -ne 0) { $mal++; $t } elseif ($i -eq 0) { $t } }
  "$($p[0]): falla $mal de $($p[1])"
}
exit 0
