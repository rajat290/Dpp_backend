$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
$startedHere = $false
$previousNodeEnv = $env:NODE_ENV
try {
  $env:NODE_ENV = 'development'
  $startMessage = & (Join-Path $PSScriptRoot 'start-local-database.ps1')
  $startMessage | Write-Output
  $startedHere = ($startMessage -match 'ready on')
  $build = Join-Path $root 'backend\dist\main.js'
  & node (Join-Path $root 'backend\node_modules\typescript\bin\tsc') -p (Join-Path $root 'backend\tsconfig.json')
  if ($LASTEXITCODE -ne 0) { throw 'Backend build failed.' }
  & node $build
} finally {
  if ($startedHere) { & (Join-Path $PSScriptRoot 'stop-local-database.ps1') *> $null }
  if ($null -eq $previousNodeEnv) { Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue } else { $env:NODE_ENV = $previousNodeEnv }
  Pop-Location
}
