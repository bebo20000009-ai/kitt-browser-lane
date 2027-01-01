#!/usr/bin/env python3
"""kitt browser lane — document job kinds.

Four kinds run here, each on its own Windows runner, nothing kept afterwards:
  letter_pdf  a letter rendered to PDF through LibreOffice
  doc_pdf     a .docx converted to PDF through LibreOffice
  zip         a set of files packed into one zip
  pdf_read    text pulled out of a PDF with pypdf

Contract: every artifact is printed as `ARTIFACT <path> <bytes>`, and a failure
prints `FAILED: <plain reason>` and exits non-zero. out/result.json carries the
same facts for the caller, with a sha256 per artifact.
"""

import base64
import hashlib
import html
import json
import os
import pathlib
import shutil
import subprocess
import sys
import zipfile

OUT = pathlib.Path(os.environ.get("OUT_DIR", "out"))
ART = OUT / "artifacts"
DATA = OUT / "data"
for d in (OUT, ART, DATA):
    d.mkdir(parents=True, exist_ok=True)

JOB = json.loads(os.environ.get("JOB") or "{}")
KIND = JOB.get("kind") or os.environ.get("KIND") or "browser"
INPUT = JOB.get("input") or JOB


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def finish(ok, artifacts=None, error=None, extra=None):
    result = {
        "ok": ok,
        "kind": KIND,
        "artifacts": artifacts or [],
        "error": error,
        "runner": os.environ.get("RUNNER_NAME", "local"),
        "os": os.environ.get("RUNNER_OS", os.name),
    }
    if extra:
        result.update(extra)
    (OUT / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    for a in artifacts or []:
        print(f"ARTIFACT {a['path']} {a['bytes']}")
    if not ok:
        print(f"FAILED: {error}")
    return 0 if ok else 1


def find_soffice():
    for name in ("soffice", "soffice.exe", "libreoffice"):
        found = shutil.which(name)
        if found:
            return found
    for cand in (
        r"C:\Program Files\LibreOffice\program\soffice.exe",
        r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
        "/usr/bin/soffice",
        "/usr/lib/libreoffice/program/soffice",
    ):
        if pathlib.Path(cand).exists():
            return cand
    return None


def soffice_to_pdf(src, outdir):
    exe = find_soffice()
    if not exe:
        raise RuntimeError("LibreOffice is not installed on this runner")
    outdir.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [exe, "--headless", "--norestore", "--convert-to", "pdf", "--outdir", str(outdir), str(src)],
        capture_output=True,
        text=True,
        timeout=240,
    )
    pdf = outdir / (pathlib.Path(src).stem + ".pdf")
    if not pdf.exists():
        raise RuntimeError(f"LibreOffice produced no PDF ({proc.stdout.strip()[:160]} {proc.stderr.strip()[:160]})".strip())
    return pdf


def write_source(name, payload):
    """Payload can be base64 bytes, plain text, or a URL."""
    path = OUT / name
    if isinstance(payload, dict):
        if payload.get("base64"):
            path.write_bytes(base64.b64decode(payload["base64"]))
            return path
        if payload.get("text") is not None:
            path.write_text(payload["text"], encoding="utf-8")
            return path
        if payload.get("url"):
            import urllib.request

            with urllib.request.urlopen(payload["url"], timeout=60) as r:
                path.write_bytes(r.read())
            return path
    if isinstance(payload, str):
        path.write_text(payload, encoding="utf-8")
        return path
    raise RuntimeError("input needs base64, text or url")


def kind_letter_pdf():
    title = str(INPUT.get("title") or "Letter")
    body = INPUT.get("body") or INPUT.get("text") or ""
    sender = str(INPUT.get("from") or "")
    date = str(INPUT.get("date") or "")
    paragraphs = "".join(f"<p>{html.escape(p)}</p>" for p in str(body).split("\n\n") if p.strip())
    doc = f"""<!doctype html><html><head><meta charset="utf-8"><style>
    @page {{ size: A4; margin: 25mm; }}
    body {{ font-family: 'Times New Roman', serif; font-size: 12pt; line-height: 1.5; color: #111; }}
    h1 {{ font-size: 15pt; margin: 0 0 18pt 0; }}
    .meta {{ font-size: 10pt; color: #555; margin-bottom: 24pt; }}
    p {{ margin: 0 0 10pt 0; white-space: pre-wrap; }}
    </style></head><body>
    <h1>{html.escape(title)}</h1>
    <div class="meta">{html.escape(sender)}{(' · ' + html.escape(date)) if date else ''}</div>
    {paragraphs}
    </body></html>"""
    src = OUT / "letter.html"
    src.write_text(doc, encoding="utf-8")
    pdf = soffice_to_pdf(src, ART)
    return [pdf]


def kind_doc_pdf():
    src = write_source(str(INPUT.get("name") or "document.docx"), INPUT.get("file") or INPUT.get("docx") or INPUT.get("base64") or INPUT.get("url"))
    pdf = soffice_to_pdf(src, ART)
    return [pdf]


def kind_zip():
    files = INPUT.get("files") or []
    if not files:
        raise RuntimeError("zip needs files[] with name plus base64 or text")
    name = str(INPUT.get("zip_name") or "bundle.zip")
    if not name.endswith(".zip"):
        name += ".zip"
    target = ART / name
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as z:
        for f in files:
            entry = str(f.get("name") or "file")
            if f.get("base64"):
                z.writestr(entry, base64.b64decode(f["base64"]))
            else:
                z.writestr(entry, str(f.get("text") or ""))
    return [target]


def kind_pdf_read():
    from pypdf import PdfReader

    src = write_source(str(INPUT.get("name") or "document.pdf"), INPUT.get("file") or INPUT.get("pdf") or INPUT.get("base64") or INPUT.get("url"))
    reader = PdfReader(str(src))
    pages = []
    for i, page in enumerate(reader.pages):
        pages.append({"page": i + 1, "text": (page.extract_text() or "").strip()})
    text = "\n\n".join(p["text"] for p in pages).strip()
    limit = int(INPUT.get("max_chars") or 40000)
    payload = {
        "pages": len(pages),
        "chars": len(text),
        "text": text[:limit],
        "per_page_chars": [len(p["text"]) for p in pages],
    }
    (DATA / "pdf-text.json").write_text(json.dumps(payload, indent=2), encoding="utf-8")
    txt = ART / (pathlib.Path(src).stem + ".txt")
    txt.write_text(text[:limit], encoding="utf-8")
    return [txt, DATA / "pdf-text.json"]


KINDS = {
    "letter_pdf": kind_letter_pdf,
    "doc_pdf": kind_doc_pdf,
    "zip": kind_zip,
    "pdf_read": kind_pdf_read,
}


def main():
    handler = KINDS.get(KIND)
    if not handler:
        return finish(False, error=f"unknown kind: {KIND}")
    try:
        paths = handler()
    except Exception as e:  # noqa: BLE001 - the reason goes back to the caller plain
        return finish(False, error=str(e).strip()[:300] or e.__class__.__name__)
    artifacts = []
    for p in paths:
        p = pathlib.Path(p)
        artifacts.append({"path": str(p).replace("\\", "/"), "bytes": p.stat().st_size, "sha256": sha256(p)})
    return finish(True, artifacts=artifacts)


if __name__ == "__main__":
    sys.exit(main())
