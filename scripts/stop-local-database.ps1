$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$pgCtl = 'C:\Program Files\PostgreSQL\18\bin\pg_ctl.exe'
$data = Join-Path $root '.local-postgres'
if (-not (Test-Path -LiteralPath $data)) { Write-Output 'No project-local PostgreSQL data directory exists.'; exit 0 }
& $pgCtl -D $data -m fast -w stop
if ($LASTEXITCODE -ne 0) { throw 'Could not stop the project-local PostgreSQL instance.' }
