$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$pgBin = 'C:\Program Files\PostgreSQL\18\bin'
$data = Join-Path $root '.local-postgres'
$server = Join-Path $pgBin 'postgres.exe'
if (-not (Test-Path -LiteralPath $data)) { throw 'Local database is not initialized. See docs/backend-implementation.md.' }
if (-not (Test-Path -LiteralPath $server)) { throw 'PostgreSQL 18 was not found at the configured local path.' }
& (Join-Path $pgBin 'pg_ctl.exe') -D $data status *> $null
if ($LASTEXITCODE -eq 0) { Write-Output 'Local PostgreSQL is already running.'; exit 0 }
$null = Start-Process -FilePath $server -ArgumentList @('-D',"`"$data`"",'-p','55555','-h','127.0.0.1') -WindowStyle Hidden -RedirectStandardOutput (Join-Path $data 'server.out.log') -RedirectStandardError (Join-Path $data 'server.err.log')
for ($attempt = 0; $attempt -lt 20; $attempt++) {
  & (Join-Path $pgBin 'pg_isready.exe') -h 127.0.0.1 -p 55555 *> $null
  if ($LASTEXITCODE -eq 0) { Write-Output 'Local PostgreSQL is ready on 127.0.0.1:55555.'; exit 0 }
  Start-Sleep -Milliseconds 500
}
Get-Content -LiteralPath (Join-Path $data 'server.err.log') -ErrorAction SilentlyContinue
throw 'PostgreSQL did not start.'
