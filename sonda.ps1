Get-ChildItem mini\*.exe | ForEach-Object { $o = & $_.FullName 2>&1 | Out-String; "{0,-28} 0x{1:X8} {2}" -f $_.Name, $LASTEXITCODE, $o.Trim() }
exit 0
