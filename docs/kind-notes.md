# Kind notes: what each lane kind is allowed to be

## lipsync_bench (MuseTalk) — timing only, never a customer deliverable

The code is MIT, with no limitation on academic or commercial use. The model weights say
"available for any purpose, even commercially", but they were trained partly on HDTF, and
MuseTalk's own Commercial Use FAQ says commercial use "needs to be confirmed with HDTF".

So the weights are not cleared for a customer's face. This kind exists to measure seconds per
frame on a free CPU runner and nothing else. Do not wire it into a paid flow, a customer
deliverable, or the public site until HDTF confirmation is in writing and recorded here.

Measured so far on windows-latest, CPU only: Python 3.12.10; torch 2.16.0+cpu installs in
68.8 s; the MuseTalk repo clones in 0.8 s; its requirements install in 57.5 s. Weight download
and inference timings come from the run that fixed the weights step.
