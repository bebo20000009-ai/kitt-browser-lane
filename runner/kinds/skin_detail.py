"""kind: skin_detail -> before/after of the skin-detail pass on one photograph.

Payload (JSON):
  { "image_b64": "<base64 of a jpg/png>",
    "strength": 1.0,            # optional, scales every layer
    "pores": 1.0,               # optional
    "crops": true }             # optional, also write a 100% crop sheet

Writes, next to the artifact path it is given:
  <out>.png            the before/after side-by-side at full size
  crops_100.png        four 100% windows: lit cheek and shadow cheek, before and after
  metrics.json         the same measurements on both halves, so the claim is checkable

Pure Pillow + numpy. No GPU, no network, deterministic for a given seed.
"""
import base64
import io
import json
import os
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

try:                                   # a real face box when OpenCV is there, a mask guess when not
    import cv2
except Exception:                      # pragma: no cover
    cv2 = None

SEED = 20270101


# ---------------------------------------------------------------- helpers
def blur(a, radius):
    """Gaussian blur one float array (H,W) or (H,W,C) in 0..1."""
    if a.ndim == 2:
        im = Image.fromarray(np.clip(a * 255.0, 0, 255).astype(np.uint8), "L")
        return np.asarray(im.filter(ImageFilter.GaussianBlur(radius))).astype(np.float32) / 255.0
    out = np.empty_like(a, dtype=np.float32)
    for c in range(a.shape[2]):
        out[..., c] = blur(a[..., c], radius)
    return out


def smooth_noise(h, w, radius, rng):
    n = rng.standard_normal((h, w)).astype(np.float32)
    n = blur(n, radius)
    n -= n.mean()
    s = n.std()
    return n / (s + 1e-6)


def skin_mask(rgb):
    """Soft 0..1 skin mask from chroma, with lips, brows and eyes pushed out."""
    r, g, b = rgb[..., 0] * 255.0, rgb[..., 1] * 255.0, rgb[..., 2] * 255.0
    y = 0.299 * r + 0.587 * g + 0.114 * b
    cb = 128.0 - 0.168736 * r - 0.331264 * g + 0.5 * b
    cr = 128.0 + 0.5 * r - 0.418688 * g - 0.081312 * b
    hard = (cb > 70) & (cb < 133) & (cr > 130) & (cr < 180) & (y > 28) & (y < 252)
    m = hard.astype(np.float32)
    # the face is the biggest skin mass: keep the dense middle of it
    if m.sum() < 500:
        return m
    im = Image.fromarray((m * 255).astype(np.uint8), "L")
    im = im.filter(ImageFilter.MaxFilter(7)).filter(ImageFilter.MinFilter(9))
    im = im.filter(ImageFilter.MinFilter(7)).filter(ImageFilter.MaxFilter(5))
    m = np.asarray(im).astype(np.float32) / 255.0
    # lips: strongly red and darker than the cheek; eyes and brows: much darker
    lip = ((cr > 168) & (y < np.percentile(y[m > 0.5], 55))).astype(np.float32)
    dark = (y < 0.55 * np.percentile(y[m > 0.5], 60)).astype(np.float32)
    m = np.clip(m - blur(np.maximum(lip, dark), 3.0) * 1.4, 0, 1)
    return blur(m, 4.0)


def detect_face(rgb):
    """Frontal face box from OpenCV's cascade, or None."""
    if cv2 is None:
        return None
    try:
        grey = (np.clip(rgb, 0, 1) * 255).astype(np.uint8)
        grey = cv2.cvtColor(grey, cv2.COLOR_RGB2GRAY)
        h, w = grey.shape
        cas = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
        hits = cas.detectMultiScale(grey, 1.08, 5, minSize=(max(48, w // 12), max(48, h // 12)))
        if len(hits) == 0:
            return None
        x, y, fw, fh = max(hits, key=lambda b: b[2] * b[3])
        return int(x), int(y), int(x + fw), int(y + fh)
    except Exception:
        return None


def face_box(mask):
    """Face box from the shape of the skin mass alone: the face is the wide band in the upper
    frame, and the shoulders are the much wider band under it. No detector needed."""
    h, w = mask.shape
    hard = mask > 0.4
    rows = hard.sum(1).astype(np.float32)
    if rows.max() < 20:
        return 0, 0, w, h
    k = max(1, h // 120)
    smooth = np.convolve(rows, np.ones(k) / k, mode="same")
    upper = smooth[: max(8, int(h * 0.62))]
    face_w = float(upper.max())
    peak = int(np.argmax(upper))
    lo, hi = 0.45 * face_w, 1.25 * face_w
    y0 = peak
    while y0 > 0 and lo < smooth[y0 - 1] < hi:
        y0 -= 1
    y1 = peak
    while y1 < h - 1 and lo < smooth[y1 + 1] < hi:
        y1 += 1
    if y1 - y0 < 0.5 * face_w:                      # keep it face-shaped
        y1 = min(h, y0 + int(1.0 * face_w))
    band = hard[y0:y1 + 1]
    cols = band.sum(0).astype(np.float32)
    keep = np.where(cols > 0.12 * cols.max())[0]
    x0, x1 = (int(keep[0]), int(keep[-1])) if keep.size else (0, w - 1)
    return x0, y0, x1, y1


def detail_pass(rgb, strength=1.0, pores=1.0, seed=SEED):
    rng = np.random.default_rng(seed)
    h, w = rgb.shape[:2]
    m = skin_mask(rgb)
    if m.max() < 0.05:
        raise SystemExit("no skin found in that image; nothing to work on")
    # the pass is strongest on the face, tapering off at the edges of the mask
    mw = np.clip(m, 0, 1) ** 1.25
    fx0, fy0, fx1, fy1 = detect_face(rgb) or face_box(m)
    face = np.zeros_like(m)
    face[fy0:fy1, fx0:fx1] = 1.0
    face = blur(face, max(6.0, min(h, w) / 40.0))
    mw = mw * (0.35 + 0.65 * face)

    # 1. detail: lift the two finest bands, keep the coarse structure untouched
    fine = rgb - blur(rgb, 1.4)
    mid = blur(rgb, 1.4) - blur(rgb, 5.0)
    low = blur(rgb, 5.0)
    out = low + mid * (1.0 + 0.30 * strength) + fine * (1.0 + 0.55 * strength)

    # 2. pores: small dark wells with a bright rim, clustered rather than uniform
    if pores > 0:
        # one pore every ~90 px on a jittered grid, in clusters of 1-3
        cell = 9
        gh, gw = h // cell + 2, w // cell + 2
        hits = rng.random((gh, gw)) < 0.09
        spots = np.zeros((h, w), np.float32)
        ys, xs = np.where(hits)
        for gy, gx in zip(ys, xs):
            cy = gy * cell + rng.uniform(0, cell)
            cx = gx * cell + rng.uniform(0, cell)
            rad = rng.uniform(0.6, 1.7)
            amp = rng.uniform(0.055, 0.150)
            y0, y1 = int(max(0, cy - 3)), int(min(h, cy + 4))
            x0, x1 = int(max(0, cx - 3)), int(min(w, cx + 4))
            if y0 >= y1 or x0 >= x1:
                continue
            yy, xx = np.mgrid[y0:y1, x0:x1]
            d = np.sqrt((yy - cy) ** 2 + (xx - cx) ** 2)
            spots[y0:y1, x0:x1] -= amp * np.exp(-(d ** 2) / (2 * rad ** 2))
        # rim light on the lit side of each well, then feather by the skin mask
        lit = np.clip(blur(rgb.mean(2), 2.0) / 0.5, 0.0, 1.6)
        rim = blur(spots, 2.2) * -0.55          # a thin bright lip on the lit side of each well
        pores_layer = (blur(spots, 0.42) + rim) * (0.65 + 0.35 * lit)
        out = out + pores_layer[..., None] * pores * strength * mw[..., None]

    # 3. uneven tone: slow redness and luminance drift, the thing that reads as skin
    tone_a = smooth_noise(h, w, max(9.0, min(h, w) / 22.0), rng)
    tone_b = smooth_noise(h, w, max(26.0, min(h, w) / 7.0), rng)
    drift = (0.62 * tone_a + 0.55 * tone_b)
    redness = 0.026 * strength * drift          # +- on the red channel
    luma = 0.016 * strength * (0.55 * tone_a - 0.45 * tone_b)
    bx = face_box(m)
    flush = np.zeros((h, w), np.float32)
    if bx[2] > bx[0]:
        fx0, fy0, fx1, fy1 = bx
        fw, fh = fx1 - fx0, fy1 - fy0
        yy, xx = np.mgrid[0:h, 0:w]
        for cx, cy, rr, amp in ((fx0 + 0.22 * fw, fy0 + 0.62 * fh, 0.16 * fw, 0.9),
                                (fx0 + 0.78 * fw, fy0 + 0.62 * fh, 0.16 * fw, 1.0),
                                (fx0 + 0.50 * fw, fy0 + 0.40 * fh, 0.12 * fw, -0.5)):
            flush += amp * np.exp(-(((xx - cx) ** 2 + (yy - cy) ** 2) / (2 * (rr + 1e-3) ** 2))).astype(np.float32)
        redness = redness + 0.030 * strength * flush
    out[..., 0] = out[..., 0] + redness * mw
    out[..., 1] = out[..., 1] + (luma - 0.45 * redness) * mw
    out[..., 2] = out[..., 2] + (luma - 0.35 * redness) * mw

    # 4. grain: film, midtone-weighted, never on the highlights
    lum = np.clip(out.mean(2), 0.0, 1.0)
    grain = rng.standard_normal((h, w)).astype(np.float32)
    grain = blur(grain, 0.5) * 0.85 + grain * 0.15
    weight = np.clip(4.0 * lum * (1.0 - lum), 0.0, 1.0) ** 0.85
    out = out + (0.012 * strength * grain * weight)[..., None] * mw[..., None]

    # 5. keep identity: outside the skin, restore the original exactly
    out = rgb * (1.0 - mw[..., None]) + out * mw[..., None]
    return np.clip(out, 0, 1), m


# ---------------------------------------------------------------- measurement
def measure(rgb, mask):
    r, g = rgb[..., 0] * 255.0, rgb[..., 1] * 255.0
    redness = r - g
    m = mask > 0.5
    if m.sum() < 100:
        m = mask > 0.1
    if m.sum() < 100:
        m = np.ones_like(mask, bool)
    lowred = blur(redness / 255.0, 15.0) * 255.0
    fine = (rgb.mean(2) - blur(rgb.mean(2), 1.2)) * 255.0
    lum = rgb.mean(2)[m] * 255.0
    return {
        "blotch": round(float(lowred[m].std()), 3),                       # uneven tone, 0-255 units
        "blotch_p90_p10": round(float(np.percentile(lowred[m], 90) - np.percentile(lowred[m], 10)), 3),
        "detail": round(float(np.abs(fine[m]).mean()), 3),                # fine texture energy
        "detail_p99": round(float(np.percentile(np.abs(fine[m]), 99)), 3),
        "luma_mean": round(float(lum.mean()), 1),
        "luma_std": round(float(lum.std()), 1),
        "skin_pixels": int(m.sum()),
    }


def cheek_windows(box, shape, mask, luma=None):
    """Two 100% windows on the densest skin in the face box: the cheek, found from the mask rather
    than guessed from the box, with the lit side named from the picture itself."""
    x0, y0, x1, y1 = box
    w, h = x1 - x0, y1 - y0
    if w < 40 or h < 40:
        x0, y0, x1, y1 = 0, 0, shape[1], shape[0]
        w, h = x1 - x0, y1 - y0
    size = max(64, min(int(min(w, h) * 0.34), 420))
    mid = x0 + w // 2
    cy = y0 + int(h * 0.52)
    a = (x0 + int(w * 0.08), cy - size // 2)
    b = (x0 + int(w * 0.58), cy - size // 2)
    first, second = "lit", "shadow"
    if luma is not None:
        l = luma[y0:y1, x0:mid].mean() if mid > x0 else 0.0
        r = luma[y0:y1, mid:x1].mean() if x1 > mid else 0.0
        if r > l:
            first, second = "shadow", "lit"
    return [(first, a, size), (second, b, size)]


def crop(img, xy, size):
    x, y = xy
    w, h = img.size
    x = max(0, min(w - size, x))
    y = max(0, min(h - size, y))
    return img.crop((x, y, x + size, y + size))


def save_img(im, path, quality=88):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".jpg", ".jpeg"):
        im.save(path, "JPEG", quality=quality, optimize=True, subsampling=1)
    else:
        im.save(path)


def label(im, text):
    from PIL import ImageDraw
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, im.width, 18], fill=(0, 0, 0))
    d.text((5, 4), text, fill=(255, 255, 255))
    return im


# ---------------------------------------------------------------- main
def main():
    if len(sys.argv) < 3:
        print("usage: skin_detail.py <job.json> <out.png>")
        return 2
    spec = json.load(open(sys.argv[1], encoding="utf-8"))
    out_path = sys.argv[2]
    raw = base64.b64decode(spec.get("image_b64") or "")
    if len(raw) < 200:
        print("no image supplied")
        return 2
    strength = float(spec.get("strength", 1.0))
    pores = float(spec.get("pores", 1.0))

    src = Image.open(io.BytesIO(raw)).convert("RGB")
    if max(src.size) > 2400:
        src.thumbnail((2400, 2400), Image.LANCZOS)
    before = np.asarray(src).astype(np.float32) / 255.0
    after, mask = detail_pass(before, strength=strength, pores=pores)

    im_before = Image.fromarray((before * 255).round().astype(np.uint8), "RGB")
    im_after = Image.fromarray((after * 255).round().astype(np.uint8), "RGB")

    # side by side, with a hairline between them; kept small enough to come back through the lane
    if im_before.width * 2 > 1400:
        scale = 1400 / (im_before.width * 2)
        im_before = im_before.resize((int(im_before.width * scale), int(im_before.height * scale)), Image.LANCZOS)
        im_after = im_after.resize((int(im_after.width * scale), int(im_after.height * scale)), Image.LANCZOS)
    gap = 6
    sheet = Image.new("RGB", (im_before.width * 2 + gap, im_before.height), (18, 18, 18))
    sheet.paste(label(im_before.copy(), "BEFORE"), (0, 0))
    sheet.paste(label(im_after.copy(), "AFTER"), (im_before.width + gap, 0))
    save_img(sheet, out_path)

    # 100% windows: lit cheek and shadow cheek, before and after
    box = detect_face(before) or face_box(mask)
    wins = cheek_windows(box, before.shape[:2], mask, before.mean(2))
    s = wins[0][2]
    strip = Image.new("RGB", (s * 4 + 18, s + 20), (18, 18, 18))
    for i, (name, xy, size) in enumerate(wins):
        strip.paste(label(crop(im_before, xy, size), f"BEFORE {name} 100%"), (i * 2 * (s + 6), 20))
        strip.paste(label(crop(im_after, xy, size), f"AFTER {name} 100%"), ((i * 2 + 1) * (s + 6), 20))
    stem, ext = os.path.splitext(out_path)
    save_img(strip, stem + "_crops_100" + (ext if ext else ".png"))

    metrics = {
        "pass": "kitt skin_detail v1",
        "strength": strength,
        "pores": pores,
        "size": list(src.size),
        "face_box": list(box),
        "before": measure(before, mask),
        "after": measure(after, mask),
        "note": "blotch is the standard deviation of the redness (R-G, 0-255) after a 15 px blur over skin pixels: "
                "higher means more uneven tone. detail is the mean absolute 1.2 px high-pass over skin pixels: "
                "higher means more fine texture.",
    }
    stem = os.path.splitext(out_path)[0]
    with open(stem + "_metrics.json", "w", encoding="utf-8") as fh:
        json.dump(metrics, fh, indent=1)
    print("METRICS " + json.dumps(metrics))
    print(f"ARTIFACT {out_path} {os.path.getsize(out_path)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
