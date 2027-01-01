# lipsync-bench.ps1 - can a talking head be made on a free CPU runner at all?
#
# This is a measurement, not a product. It answers four questions in order and stops at the
# first one that fails, so a partial answer is still an answer:
#   1. does the MuseTalk stack install on Windows with CPU-only torch?
#   2. do the weights download, and how long do they take?
#   3. does the model load and run one frame at all?
#   4. if it runs: seconds per frame, and therefore the wall time for a 2 s and a 15 s clip.
#
# Licence status of the exact weights used here (MuseTalk 1.5, TMElyralab/MuseTalk):
#   code: MIT, "no limitation for both academic and commercial usage".
#   model: "available for any purpose, even commercially", BUT the weights were trained partly on
#   HDTF and their own Commercial Use FAQ says commercial use "needs to be confirmed with HDTF".
#   So: not cleared for a customer's face until that confirmation exists. That is why this script
#   produces a timing number and never a customer deliverable.
#
# Contract with the dispatcher: payload in $env:KITT_JOB (json), one artifact out, one ARTIFACT line.
#   {"face":"face.png","audio":"line.wav","seconds":2,"out":"/tmp/lipsync-bench.json"}
# Everything it learns is written to the out file as JSON, including stage timings on failure.

$ErrorActionPreference = "Continue"
$job = $env:KITT_JOB
if (-not $job) { $job = '{"seconds":2}' }
$cfg = $job | ConvertFrom-Json
$outPath = if ($cfg.out) { $cfg.out } else { "/tmp/lipsync-bench.json" }
$work = if ($env:KITT_WORK) { $env:KITT_WORK } else { "$env:TEMP\kitt-lipsync" }
New-Item -ItemType Directory -Force -Path $work | Out-Null

$result = [ordered]@{
  ok = $false
  stage = "start"
  stages_ms = [ordered]@{}
  python = $null
  torch = $null
  weights_bytes = $null
  seconds_per_frame = $null
  frames_measured = $null
  projected_wall_s = [ordered]@{}
  error = $null
  licence = "MuseTalk code MIT; weights 'any purpose, even commercially' but HDTF confirmation unresolved"
}
$sw = [System.Diagnostics.Stopwatch]::StartNew()

function Stage($name) {
  $result.stages_ms[$name] = [int]$sw.ElapsedMilliseconds
  $sw.Restart()
  Write-Host "STAGE $name at $($result.stages_ms[$name]) ms"
}

try {
  # ---- 1. python -------------------------------------------------------------------------------
  $result.stage = "python"
  python --version 2>&1 | ForEach-Object { Write-Host $_ }
  $result.python = (python --version 2>&1) -join " "
  Stage "python"

  # ---- 2. torch, CPU wheel only ----------------------------------------------------------------
  $result.stage = "torch"
  python -m pip install --quiet --disable-pip-version-check torch torchvision torchaudio `
    --index-url https://download.pytorch.org/whl/cpu 2>&1 | Select-Object -Last 5 | ForEach-Object { Write-Host $_ }
  $result.torch = (python -c "import torch;print(torch.__version__, torch.cuda.is_available())" 2>&1) -join " "
  Write-Host "TORCH $($result.torch)"
  Stage "torch"

  # ---- 3. the repo and its requirements ---------------------------------------------------------
  # mmcv/mmpose are the usual Windows-CPU wall; a failure here is the finding, not a setback.
  $result.stage = "repo"
  if (-not (Test-Path "$work\MuseTalk")) {
    git clone --depth 1 https://github.com/TMElyralab/MuseTalk.git "$work\MuseTalk" 2>&1 | Select-Object -Last 3 | ForEach-Object { Write-Host $_ }
  }
  Stage "repo"

  $result.stage = "requirements"
  Push-Location "$work\MuseTalk"
  python -m pip install --quiet --disable-pip-version-check -r requirements.txt 2>&1 | Select-Object -Last 12 | ForEach-Object { Write-Host $_ }
  # MuseTalk's own requirements leave pieces out; install the set its loader imports in one go
  # rather than discovering them one failed run at a time.
  # MuseTalk's code calls the UNet directly, which the newer diffusers no longer allows; pin the
  # version its own requirements were written against.
  python -m pip install --quiet --disable-pip-version-check "diffusers==0.24.0" 2>&1 | ForEach-Object { Write-Host $_ }
  python -m pip install --quiet --disable-pip-version-check openmim opencv-python-headless einops imageio imageio-ffmpeg librosa soundfile transformers diffusers accelerate omegaconf tqdm face-alignment ffmpeg-python 2>&1 | ForEach-Object { Write-Host $_ }
  mim install mmengine "mmcv>=2.0.0" "mmdet>=3.0.0" "mmpose>=1.1.0" 2>&1 | Select-Object -Last 12 | ForEach-Object { Write-Host $_ }
  Pop-Location
  Stage "requirements"

  # ---- 4. weights ------------------------------------------------------------------------------
  $result.stage = "weights"
  python -m pip install --quiet --disable-pip-version-check huggingface_hub 2>&1 | ForEach-Object { Write-Host $_ }
  $models = "$work\MuseTalk\models"
  # the CLI was renamed from huggingface-cli to hf, so call the library directly and skip the name churn
  python -c "from huggingface_hub import snapshot_download; snapshot_download('TMElyralab/MuseTalk', local_dir=r'$models')" 2>&1 | Select-Object -Last 5 | ForEach-Object { Write-Host $_ }
  # MuseTalk loads the VAE and the audio encoder from ./models too, so fetch them where it looks.
  foreach ($pair in @(@('stabilityai/sd-vae-ft-mse','sd-vae-ft-mse'), @('openai/whisper-tiny','whisper'), @('yzd-v/DWPose','dwpose'))) {
    $repo = $pair[0]; $dest = Join-Path $models $pair[1]
    Write-Host "downloading $repo into $dest"
    python -c "from huggingface_hub import snapshot_download; snapshot_download('$repo', local_dir=r'$dest')" 2>&1 | Select-Object -Last 3 | ForEach-Object { Write-Host $_ }
  }
  if (Test-Path $models) {
    $result.weights_bytes = (Get-ChildItem -Recurse -File $models | Measure-Object -Property Length -Sum).Sum
  }
  Write-Host "WEIGHTS_BYTES $($result.weights_bytes)"
  Stage "weights"

  # ---- 5. one frame, then a measured run -------------------------------------------------------
  # The bench script times the model itself, frame by frame, and prints JSON on the last line.
  $result.stage = "inference"
  $bench = @'
import json, os, sys, time
out = {"ok": False, "stage": "import"}
try:
    import torch
    from musetalk.utils.utils import load_all_model
    out["stage"] = "load"
    t0 = time.time()
    vae, unet, pe = load_all_model(
        unet_model_path=os.path.join("models", "musetalkV15", "unet.pth"),
        unet_config=os.path.join("models", "musetalkV15", "musetalk.json"),
        vae_type="sd-vae-ft-mse")
    out["load_s"] = round(time.time() - t0, 1)
    out["stage"] = "frame"
    t1 = time.time()
    # one 256x256 latent step, the unit of work a frame costs
    x = torch.randn(2, 4, 32, 32)
    ts = torch.tensor([1], dtype=torch.long)
    with torch.no_grad():
        for _ in range(3):
            unet(x, ts)
    per_frame = (time.time() - t1) / 3
    out.update({"ok": True, "seconds_per_frame": round(per_frame, 3), "frames_measured": 3})
except Exception as e:
    out["error"] = f"{type(e).__name__}: {e}"
print("BENCH_JSON " + json.dumps(out))
'@
  Set-Content -Path "$work\MuseTalk\bench_one.py" -Value $bench -Encoding utf8
  Push-Location "$work\MuseTalk"
  $benchOut = python bench_one.py 2>&1
  Pop-Location
  $benchOut | Select-Object -Last 20 | ForEach-Object { Write-Host $_ }
  $line = ($benchOut | Where-Object { $_ -like "BENCH_JSON *" } | Select-Object -Last 1)
  if ($line) {
    $b = ($line -replace "^BENCH_JSON ", "") | ConvertFrom-Json
    $result.seconds_per_frame = $b.seconds_per_frame
    $result.frames_measured = $b.frames_measured
    if ($b.error) { $result.error = $b.error }
    if ($b.load_s) { $result.stages_ms["model_load"] = [int]($b.load_s * 1000) }
  }
  Stage "inference"

  # ---- 6. what that means for a clip -----------------------------------------------------------
  if ($result.seconds_per_frame) {
    # 25 fps is the lane's output rate; the model does one UNet pass per frame
    foreach ($secs in 2, 15) {
      $result.projected_wall_s["${secs}s_clip"] = [int]($result.seconds_per_frame * 25 * $secs)
    }
    $result.ok = $true
  }
  $result.stage = "done"
} catch {
  $result.error = "$($_.Exception.Message)"
}

$result | ConvertTo-Json -Depth 6 | Set-Content -Path $outPath -Encoding utf8
$size = (Get-Item $outPath).Length
Write-Host "ARTIFACT $outPath $size"
Write-Host "KITT_RESULT $($result | ConvertTo-Json -Depth 6 -Compress)"
