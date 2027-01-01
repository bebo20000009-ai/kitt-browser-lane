<#
  kind: blender3d - one 1920x1080 Cycles render, on the Windows lane.

  Called the way the lane calls every kind:
      render.ps1 -JobJson <payload.json> -Out <artifact path>
  The payload file's content IS the job: {"kind":"blender3d","subject":"bottle","samples":64,...}
  Nothing is read from the environment. Exactly one artifact is written to -Out. On failure the
  script exits non-zero with one plain sentence, and no file is left behind.

  What it installs, and why: Blender is not on the runner image, so the job fetches the official
  portable 4.2.3 zip and expands it inside the job's temp dir. The HDRI is CC0 from Poly Haven.
  Nothing is uploaded from here: the wrapper hashes the artifact and pushes it back.
#>
param([Parameter(Mandatory = $true)][string]$JobJson, [Parameter(Mandatory = $true)][string]$Out)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$work = Join-Path $env:RUNNER_TEMP ("kitt-render-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $work | Out-Null

try {
  if (-not (Test-Path $JobJson)) { throw "no payload file at $JobJson" }
  $job = Get-Content -Raw $JobJson | ConvertFrom-Json
  $subject = [string]$job.subject
  if (-not $subject) { $subject = "bottle" }
  if (@("bottle", "kettle", "bowl") -notcontains $subject) { throw "unknown subject '$subject'" }
  $samples = 64; if ($job.samples) { $samples = [int]$job.samples }
  $width = 1920; if ($job.width) { $width = [int]$job.width }
  $height = 1080; if ($job.height) { $height = [int]$job.height }

  # ---- Blender, portable, inside the job -------------------------------------------------------
  $blenderDir = Join-Path $work "blender"
  $zip = Join-Path $work "blender.zip"
  $url = "https://download.blender.org/release/Blender4.2/blender-4.2.3-windows-x64.zip"
  Write-Output "fetching $url"
  Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
  Expand-Archive -Path $zip -DestinationPath $blenderDir -Force
  $exe = Get-ChildItem -Path $blenderDir -Recurse -Filter blender.exe | Select-Object -First 1
  if (-not $exe) { throw "blender.exe not found after expanding the official zip" }

  # ---- a CC0 HDRI, because a flat world colour never looks paid ---------------------------------
  $hdri = Join-Path $work "studio.hdr"
  Invoke-WebRequest -Uri "https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/2k/studio_small_03_2k.hdr" `
    -OutFile $hdri -UseBasicParsing
  if ((Get-Item $hdri).Length -lt 100000) { throw "the HDRI did not download properly" }

  # ---- the scene script ships beside this file ---------------------------------------------------
  $scene = Join-Path $PSScriptRoot "scene.py"
  if (-not (Test-Path $scene)) { throw "scene.py is missing next to render.ps1" }
  $renderOut = Join-Path $work "render.png"

  $env:KITT_SCENE = (@{ subject = $subject; width = $width; height = $height; samples = $samples;
                        out = $renderOut; hdri = $hdri } | ConvertTo-Json -Compress)
  $env:KITT_DENOISE = "1"
  Write-Output "rendering $subject at ${width}x${height}, $samples samples"
  & $exe.FullName -b --factory-startup --python $scene
  if ($LASTEXITCODE -ne 0) { throw "blender exited with $LASTEXITCODE" }
  if (-not (Test-Path $renderOut)) { throw "blender produced no image" }
  if ((Get-Item $renderOut).Length -lt 20000) { throw "the render is suspiciously small" }

  Copy-Item $renderOut $Out -Force
  Write-Output "ARTIFACT $Out $((Get-Item $Out).Length)"
}
catch {
  Write-Error $_.Exception.Message
  if (Test-Path $Out) { Remove-Item $Out -Force }
  exit 1
}
finally {
  if (Test-Path $work) { Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue }
}
