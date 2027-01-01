"""kind: pdf_read -> a JSON answer, using pypdf (pip install, a normal build step)."""
import base64, json, sys

from pypdf import PdfReader

spec = json.load(open(sys.argv[1], encoding="utf-8"))
out = sys.argv[2]
raw = base64.b64decode(spec.get("file_b64") or "")
if len(raw) < 100:
    print("no pdf supplied"); sys.exit(2)
open("in.pdf", "wb").write(raw)
reader = PdfReader("in.pdf")
pages = [(i + 1, (p.extract_text() or "")) for i, p in enumerate(reader.pages)]
body = "\n\n".join(t for _, t in pages).strip()
if not body:
    print("that PDF has no text layer"); sys.exit(3)
question = (spec.get("question") or "").strip()
words = [w.strip("؟?.,،").lower() for w in question.split() if len(w) > 2]
hits = [(n, t) for n, t in pages if any(w in t.lower() for w in words)] if words else []
ans = {"question": question, "chars_read": len(body), "pages": len(pages),
       "answer_from_document": (hits[0][1][:1200] if hits else ""),
       "answer_page": (hits[0][0] if hits else None),
       "passages_matched": len(hits),
       "note": ("the passage that contains the words of the question, from the document itself"
                if hits else "no passage contained the words of the question; the full text is below"),
       "text": body[:20000]}
json.dump(ans, open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("ARTIFACT", out)
