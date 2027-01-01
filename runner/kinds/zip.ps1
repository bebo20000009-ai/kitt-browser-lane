# kind: zip  ->  one ZIP, built with what Windows already has
param([string]$JobJson, [string]$Out)
$spec = Get-Content -Raw $JobJson | ConvertFrom-Json
$src = Join-Path $env:RUNNER_TEMP "zipsrc"
New-Item -ItemType Directory -Force -Path $src | Out-Null
foreach ($f in $spec.files) {
  $name = [IO.Path]::GetFileName([string]$f.name)
  if (-not $name) { $name = "file" }
  [IO.File]::WriteAllBytes((Join-Path $src $name), [Convert]::FromBase64String([string]$f.b64))
}
if (-not (Test-Path $src) -or (Get-ChildItem $src).Count -eq 0) { throw "no files to zip" }
Compress-Archive -Path (Join-Path $src "*") -DestinationPath $Out -Force
if (-not (Test-Path $Out) -or (Get-Item $Out).Length -lt 100) { throw "zip produced nothing" }
Write-Output "ARTIFACT $Out $((Get-Item $Out).Length)"
