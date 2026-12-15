"""
book_pages.py

Shows a cited book page the way it is printed, with the cited passage highlighted, without ever
sending the book itself: each request renders ONE page of the PDF to a PNG on the server.

The chat's source panel asks for the cited page and may step to the pages either side of it
(BOOK_PAGE_WINDOW); anything further is refused. The reader sees the book's own layout, the
passage relied on is marked, and there is no PDF to download.

Used through search_documents.py actions "book_page" and "locate_book_passage".
"""

import base64
import os
import re
import sys

try:
    import pymupdf as fitz  # PyMuPDF
except ImportError:  # older PyMuPDF releases
    import fitz

_HERE = os.path.dirname(os.path.abspath(__file__))
BOOKS_DIR = os.getenv("BOOKS_DIR") or os.path.join(os.path.dirname(_HERE), "books")
HIGHLIGHT_RGB = (1.0, 0.86, 0.2)
MAX_ZOOM = 2.5
WINDOW_WORDS = 7
WINDOW_STEP = 4


def _book_path(file_name):
    name = os.path.basename(str(file_name or ""))
    if not name.lower().endswith(".pdf"):
        return None
    path = os.path.join(BOOKS_DIR, name)
    return path if os.path.isfile(path) else None


def _words(text):
    text = re.sub(r"[­]", "", str(text or ""))
    text = re.sub(r"-\s*\n\s*", "", text)
    return [w for w in re.split(r"\s+", text) if w]


def _passage_rects(page, passage):
    """Rectangles on `page` covered by the passage: the passage is searched in overlapping
    windows of a few words, so line breaks, hyphenation and footnote markers in the printed text
    only cost the windows they fall in."""
    words = _words(passage)
    if len(words) < 3:
        return []
    rects = []
    for start in range(0, max(1, len(words) - WINDOW_WORDS + 1), WINDOW_STEP):
        phrase = " ".join(words[start:start + WINDOW_WORDS])
        phrase = phrase.strip(" ,;:")
        if len(phrase) < 12:
            continue
        try:
            rects.extend(page.search_for(phrase, quads=False))
        except Exception:
            continue
    tail = " ".join(words[-WINDOW_WORDS:])
    if len(tail) >= 12:
        try:
            rects.extend(page.search_for(tail))
        except Exception:
            pass
    return _merge_lines(rects)


def _merge_lines(rects):
    """One rectangle per text line, so the highlight reads as a marker stroke, not tiles."""
    lines = []
    for r in sorted(rects, key=lambda r: (round(r.y0, 0), r.x0)):
        for line in lines:
            if abs(line.y0 - r.y0) < 2.5 and abs(line.y1 - r.y1) < 2.5:
                line.include_rect(r)
                break
        else:
            lines.append(fitz.Rect(r))
    return lines


def _score_page(page, passage):
    return len(_passage_rects(page, passage))


def locate_passage(file_name, page_hint, text):
    """The 1-based PDF page that holds the passage: the hinted page, else a neighbour (a chunk
    can run onto the next page), else None."""
    path = _book_path(file_name)
    if not path:
        return None
    try:
        hint = int(page_hint)
    except (TypeError, ValueError):
        hint = 1
    with fitz.open(path) as doc:
        best, best_score = None, 0
        for number in [hint, hint + 1, hint - 1, hint + 2]:
            if 1 <= number <= doc.page_count:
                score = _score_page(doc[number - 1], text)
                if score > best_score:
                    best, best_score = number, score
        return {"page": best or hint, "matched": best_score > 0, "pages": doc.page_count}


def render_page(file_name, page, highlight="", zoom=2.0):
    path = _book_path(file_name)
    if not path:
        return {"error": "Book not found"}
    try:
        number = int(page)
    except (TypeError, ValueError):
        return {"error": "Bad page number"}
    zoom = max(1.0, min(float(zoom or 2.0), MAX_ZOOM))
    with fitz.open(path) as doc:
        if not 1 <= number <= doc.page_count:
            return {"error": "Page out of range"}
        pg = doc[number - 1]
        rects = _passage_rects(pg, highlight) if highlight else []
        for rect in rects:
            annot = pg.add_highlight_annot(rect)
            annot.set_colors(stroke=HIGHLIGHT_RGB)
            annot.set_opacity(0.45)
            annot.update()
        pix = pg.get_pixmap(matrix=fitz.Matrix(zoom, zoom), annots=True, alpha=False)
        png = pix.tobytes("png")
        first_hit = None
        if rects:
            first_hit = round(min(r.y0 for r in rects) / pg.rect.height, 4)
        return {
            "page": number,
            "label": pg.get_label() or str(number),
            "pages": doc.page_count,
            "width": pix.width,
            "height": pix.height,
            "highlighted": len(rects),
            "first_hit": first_hit,
            "png": base64.b64encode(png).decode("ascii"),
        }


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    result = render_page(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "")
    png = result.pop("png", None)
    print(result)
    if png and len(sys.argv) > 4:
        with open(sys.argv[4], "wb") as f:
            f.write(base64.b64decode(png))


# ---------- FULL-TEXT LOOKUP (exact names such as case titles) ----------
#
# Semantic search finds passages by meaning; a party name ("Bentley Stevens v Jones") has
# little meaning to match. The page text of every book is read once into a cache and searched
# for the exact name, so every page that discusses the case is found.

import json
import unicodedata

TEXT_CACHE = os.path.join(_HERE, "book_text_cache.json")
_TEXTS = None
_FOLDED = None


def _fold(text):
    text = unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode("ascii").lower()
    text = re.sub(r"-\s*\n\s*", "", text)
    text = re.sub(r"\bversus\b|\bvs\.?(?=\s)|\bv\.(?=\s)", " v ", text)
    text = re.sub(r"[^a-z0-9]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def _book_files():
    try:
        return sorted(f for f in os.listdir(BOOKS_DIR) if f.lower().endswith(".pdf"))
    except OSError:
        return []


def book_texts():
    """{file_name: [page text, ...]} for every book, from the cache when it is current."""
    global _TEXTS
    if _TEXTS is not None:
        return _TEXTS
    files = _book_files()
    signature = {f: os.path.getsize(os.path.join(BOOKS_DIR, f)) for f in files}
    try:
        with open(TEXT_CACHE, encoding="utf-8") as fh:
            cached = json.load(fh)
        if cached.get("signature") == signature:
            _TEXTS = cached["texts"]
            return _TEXTS
    except (OSError, ValueError, KeyError):
        pass
    texts = {}
    for f in files:
        with fitz.open(os.path.join(BOOKS_DIR, f)) as doc:
            texts[f] = [page.get_text("text") for page in doc]
    try:
        with open(TEXT_CACHE, "w", encoding="utf-8") as fh:
            json.dump({"signature": signature, "texts": texts}, fh)
    except OSError as e:
        sys.stderr.write(f"[Book text] Cache not written: {e}\n")
    _TEXTS = texts
    return texts


def find_phrase(phrase, skip_page=None, limit=8):
    """Pages that contain `phrase` (case, punctuation and "v."/"vs" ignored), the pages with the
    most mentions first. `skip_page(file_name, page)` drops pages such as a table of cases.
    Returns [{file_name, page, hits, text}] with `text` the page text."""
    global _FOLDED
    wanted = _fold(phrase)
    if len(wanted) < 6:
        return []
    texts = book_texts()
    if _FOLDED is None:
        _FOLDED = {f: [_fold(t) for t in pages] for f, pages in texts.items()}
    found = []
    for file_name, pages in texts.items():
        for number, text in enumerate(pages, start=1):
            folded = _FOLDED[file_name][number - 1]
            hits = folded.count(wanted)
            if not hits or (skip_page and skip_page(file_name, number)):
                continue
            found.append({"file_name": file_name, "page": number, "hits": hits, "text": text})
    found.sort(key=lambda r: (-r["hits"], r["file_name"], r["page"]))
    return found[:limit]


def passage_around(text, phrase, size=1400):
    """The part of a page's text around the first mention of `phrase`."""
    clean = re.sub(r"-\s*\n\s*", "", str(text or ""))
    clean = re.sub(r"\s+", " ", clean).strip()
    words = _fold(phrase).split()
    start = 0
    if words:
        m = re.search(re.escape(words[0]), clean, flags=re.IGNORECASE)
        if m:
            start = m.start()
    begin = max(0, start - size // 3)
    cut = clean.rfind(". ", 0, begin)
    if cut != -1 and begin - cut < 300:
        begin = cut + 2
    return clean[begin:begin + size].strip()
