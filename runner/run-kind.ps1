# one document kind, one artifact, one plain result
param([string]$Kind, [string]$JobFile, [string]$OutDir)

$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$resultPath = Join-Path (Split-Path $OutDir -Parent) "result.json"

$ext = switch ($Kind) { "zip" { "zip" } "pdf_read" { "json" } "skin_detail" { "jpg" } "render" { "png" } "blender3d" { "png" } default { "pdf" } }
$out = Join-Path $OutDir ("result." + $ext)

try {
  if ($Kind -eq "zip") {
    $log = pwsh -NoProfile -File "runner/kinds/zip.ps1" -JobJson $JobFile -Out $out 2>&1
  } elseif ($Kind -eq "pdf_read") {
    $log = python "runner/kinds/pdf_read.py" $JobFile $out 2>&1
  } elseif ($Kind -eq "letter_pdf" -or $Kind -eq "doc_pdf") {
    $log = pwsh -NoProfile -File "runner/kinds/doc_to_pdf.ps1" -JobJson $JobFile -Out $out 2>&1
  } elseif ($Kind -eq "skin_detail") {
    $log = python "runner/kinds/skin_detail.py" $JobFile $out 2>&1
  } elseif ($Kind -eq "render" -or $Kind -eq "blender3d") {
    if (-not (Test-Path "runner/kinds/render.ps1")) { throw "the render kind is not in this lane yet" }
    $log = pwsh -NoProfile -File "runner/kinds/render.ps1" -JobJson $JobFile -Out $out 2>&1
  } else {
    throw "unknown kind: $Kind"
  }
  $log | ForEach-Object { Write-Output $_ }
  if ($LASTEXITCODE -ne 0) { throw (($log | Out-String).Trim()) }
  if (-not (Test-Path $out)) { throw "the kind wrote no artifact" }
  $bytes = (Get-Item $out).Length
  if ($bytes -lt 1) { throw "the artifact is empty" }
  $sha = (Get-FileHash $out -Algorithm SHA256).Hash.ToLower()

  [ordered]@{
    ok = $true; kind = $Kind; runner = $env:RUNNER_NAME; os = $env:RUNNER_OS
    artifact = [ordered]@{ name = (Split-Path $out -Leaf); bytes = $bytes; sha256 = $sha }
  } | ConvertTo-Json -Depth 5 | Set-Content -Path $resultPath -Encoding UTF8

  Write-Output "ARTIFACT $out $bytes"
  Write-Output "SHA256 $sha"
  exit 0
} catch {
  $msg = ($_ | Out-String).Trim()
  if ($msg.Length -gt 400) { $msg = $msg.Substring(0, 400) }
  [ordered]@{ ok = $false; kind = $Kind; error = $msg; runner = $env:RUNNER_NAME; os = $env:RUNNER_OS } |
    ConvertTo-Json -Depth 5 | Set-Content -Path $resultPath -Encoding UTF8
  Write-Output "FAILED: $msg"
  exit 1
}
