# kinds: letter_pdf, doc_pdf -> one PDF, via LibreOffice installed as a normal build step
param([string]$JobJson, [string]$Out)
$spec = Get-Content -Raw $JobJson | ConvertFrom-Json
$soffice = "C:\Program Files\LibreOffice\program\soffice.exe"
if (-not (Test-Path $soffice)) {
  choco install libreoffice-fresh -y --no-progress | Out-Null
}
if (-not (Test-Path $soffice)) { throw "libreoffice not available" }
$work = Join-Path $env:RUNNER_TEMP "docwork"
New-Item -ItemType Directory -Force -Path $work | Out-Null
if ($spec.file_b64) {
  $name = [IO.Path]::GetFileName([string]$spec.filename); if (-not $name) { $name = "in.docx" }
  [IO.File]::WriteAllBytes((Join-Path $work $name), [Convert]::FromBase64String([string]$spec.file_b64))
  $src = Join-Path $work $name
} else {
  if (-not $spec.text) { throw "no text to turn into a document" }
  $src = Join-Path $work "in.txt"
  Set-Content -Path $src -Value ([string]$spec.text) -Encoding UTF8
}
& $soffice --headless --convert-to pdf --outdir $work $src | Out-Null
$pdf = [IO.Path]::ChangeExtension($src, ".pdf")
if (-not (Test-Path $pdf)) { throw "soffice produced nothing" }
Copy-Item $pdf $Out -Force
Write-Output "ARTIFACT $Out $((Get-Item $Out).Length)"
