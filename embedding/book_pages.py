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
    # Dot leaders (". . . . ." in tables of cases and contents) match every line: drop them.
    text = re.sub(r"(?:\.\s*){3,}", " ", text)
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
        if len(phrase) < 12 or len(re.findall(r"[A-Za-z]{3,}", phrase)) < 3:
            continue
        try:
            rects.extend(page.search_for(phrase, quads=False))
        except Exception:
            continue
    tail = " ".join(words[-WINDOW_WORDS:])
    if len(tail) >= 12 and len(re.findall(r"[A-Za-z]{3,}", tail)) >= 3:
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


# ---------- THE CITED PASSAGE ONLY ----------
#
# The source panel shows only what the answer relied on: the highlighted lines of the printed
# page, cropped from the rendered page, under the chapter and the nearest heading above them.

EXCERPT_PAD = 5          # points above and below the highlighted lines
RUNNING_HEAD_ZONE = 0.12  # top share of the page that holds the running head (chapter title)
FOOTER_ZONE = 0.93


def _line_text(line):
    return "".join(span.get("text", "") for span in line.get("spans", [])).strip()


def _text_lines(page):
    """[(bbox, text, size, bold, italic)] for every text line on the page, top to bottom."""
    lines = []
    for block in page.get_text("dict").get("blocks", []):
        for line in block.get("lines", []):
            text = _line_text(line)
            spans = [s for s in line.get("spans", []) if s.get("text", "").strip()]
            if not text or not spans:
                continue
            size = max(s.get("size", 0) for s in spans)
            bold = all((s.get("flags", 0) & 16) or "bold" in s.get("font", "").lower() or "black" in s.get("font", "").lower() for s in spans)
            italic = all((s.get("flags", 0) & 2) or "it" in s.get("font", "").lower()[-3:] for s in spans)
            lines.append((fitz.Rect(line["bbox"]), text, size, bold, italic))
    lines.sort(key=lambda l: (round(l[0].y0), l[0].x0))
    return lines


def _body_size(lines):
    sizes = {}
    for rect, text, size, bold, italic in lines:
        sizes[round(size, 1)] = sizes.get(round(size, 1), 0) + len(text)
    return max(sizes, key=sizes.get) if sizes else 10.0


def _clean_label(text):
    text = re.sub(r"\s+", " ", str(text or "")).strip(" .:-–—")
    text = re.sub(r"(?<=\w)\d{1,3}$", "", text)  # a footnote marker stuck to the last word
    return text


def _running_head(lines, page_height):
    """The chapter title printed at the top of the page, if any (not a bare page number)."""
    top = [l for l in lines if l[0].y1 <= page_height * RUNNING_HEAD_ZONE]
    text = " ".join(l[1] for l in top if not re.fullmatch(r"[\divxlcIVXLC.\s]+", l[1]))
    text = _clean_label(text)
    return text if 6 <= len(text) <= 220 else ""


def _heading_above(lines, y, body_size, page_height):
    """The nearest heading above `y`: a bold line, or one printed larger than the body text.
    A heading set over two lines is joined."""
    heading, last_rect = [], None
    for rect, text, size, bold, italic in lines:
        if rect.y1 > y + 1:
            break
        if rect.y1 <= page_height * RUNNING_HEAD_ZONE:
            continue
        is_heading = (bold or size >= body_size + 0.8) and 2 < len(text) <= 140 and not re.fullmatch(r"[\d.\s]+", text)
        if not is_heading:
            continue
        if last_rect is not None and -4 <= rect.y0 - last_rect.y1 <= 8:
            heading.append(text)
        else:
            heading = [text]
        last_rect = rect
    return _clean_label(" ".join(heading))


def _crop(page, rects, zoom, highlight=None):
    """A PNG of the page between the top of `rects` and their bottom, the full width of the
    text column. `highlight` (default: `rects`) are the rectangles marked in yellow."""
    lines = _text_lines(page)
    body = [l[0] for l in lines if page.rect.height * RUNNING_HEAD_ZONE < l[0].y0 < page.rect.height * FOOTER_ZONE]
    x0 = min((r.x0 for r in body), default=page.rect.x0 + 36)
    x1 = max((r.x1 for r in body), default=page.rect.x1 - 36)
    top = min(r.y0 for r in rects)
    bottom = max(r.y1 for r in rects)
    # Stop short of the lines either side, so no half-cut line shows at the edges.
    above = max((l[0].y1 for l in lines if l[0].y1 <= top + 1), default=top - EXCERPT_PAD)
    below = min((l[0].y0 for l in lines if l[0].y0 >= bottom - 1), default=bottom + EXCERPT_PAD)
    clip = fitz.Rect(max(page.rect.x0, x0 - 8), max(page.rect.y0, top - EXCERPT_PAD, above + 0.5),
                     min(page.rect.x1, x1 + 8), min(page.rect.y1, bottom + EXCERPT_PAD, below - 0.5))
    for rect in (rects if highlight is None else highlight):
        annot = page.add_highlight_annot(rect)
        annot.set_colors(stroke=HIGHLIGHT_RGB)
        annot.set_opacity(0.45)
        annot.update()
    pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), clip=clip, annots=True, alpha=False)
    return pix.tobytes("png"), pix.width, pix.height


# ---------- THE WORDS RELIED ON, IN THEIR PARAGRAPHS ----------
#
# The reader sees the whole paragraph(s) holding the words the answer relies on (the text before
# and after them is the context), and only those words are highlighted.

MAX_PARAGRAPH_SHARE = 0.55   # a "paragraph" taller than this share of the page is cut to the lines around the words
LINES_AROUND = 3


def _phrase_rects(page, phrase):
    """Rectangles (one per line) of `phrase` on the page."""
    phrase = re.sub(r"\s+", " ", str(phrase or "")).strip()
    if len(phrase) < 3:
        return []
    try:
        hits = page.search_for(phrase)
    except Exception:
        hits = []
    if hits:
        return hits
    # A phrase broken by a footnote marker or a hyphenated line: matched a few words at a time.
    return _passage_rects(page, phrase) if len(_words(phrase)) >= 4 else []


def _mark_rects(page, marks, top, bottom):
    """The rectangles of the marked phrases that lie within [top, bottom] (the cited passage)."""
    # Words in the running head or in a heading are where the passage sits, not what it says:
    # marking them would stretch the crop over unmarked paragraphs.
    head_line = page.rect.height * RUNNING_HEAD_ZONE
    headings = _heading_blocks(page)
    found = []
    for phrase in marks or []:
        found.extend(
            r for r in _phrase_rects(page, phrase)
            if r.y1 >= top and r.y0 <= bottom and r.y1 > head_line
            and not any(_mostly_inside(r, h) for h in headings)
        )
    return _merge_lines(found)


def _mostly_inside(rect, block):
    """Whether most of `rect` lies inside `block`."""
    area = fitz.Rect(rect).get_area()
    return bool(area) and (fitz.Rect(rect) & block).get_area() >= 0.6 * area


def _heading_blocks(page):
    """Text blocks that are headings: one short line of capitals, or a short line with no
    sentence punctuation at its end."""
    out = []
    for b in page.get_text("blocks"):
        if len(b) <= 6 or b[6] != 0:
            continue
        text = " ".join(str(b[4]).split())
        words = text.split()
        if not words or len(words) > 14:
            continue
        letters = [c for c in text if c.isalpha()]
        caps = letters and sum(c.isupper() for c in letters) / len(letters) > 0.85
        if caps or not text.rstrip("”’\"')").endswith((".", ":", ";", ",", "—", "-")):
            out.append(fitz.Rect(b[:4]))
    return out


def _paragraph_area(page, marks):
    """The text blocks (paragraphs) that hold the marked words; a very tall block is cut to the
    lines around them."""
    blocks = [fitz.Rect(b[:4]) for b in page.get_text("blocks") if len(b) > 6 and b[6] == 0]
    body = [b for b in blocks if b.y1 > page.rect.height * RUNNING_HEAD_ZONE and b.y0 < page.rect.height * FOOTER_ZONE]
    held = [b for b in body if any(b.intersects(r) for r in marks)]
    if not held:
        held = [fitz.Rect(r) for r in marks]
    area = fitz.Rect(held[0])
    for b in held[1:]:
        area.include_rect(b)
    for r in marks:
        area.include_rect(r)
    if area.height > page.rect.height * MAX_PARAGRAPH_SHARE:
        lines = [l[0] for l in _text_lines(page) if area.y0 - 1 <= l[0].y0 and l[0].y1 <= area.y1 + 1]
        top = min(r.y0 for r in marks)
        bottom = max(r.y1 for r in marks)
        before = [l for l in lines if l.y1 <= top + 1][-LINES_AROUND:]
        after = [l for l in lines if l.y0 >= bottom - 1][:LINES_AROUND]
        area = fitz.Rect(area.x0, min([top] + [l.y0 for l in before]), area.x1, max([bottom] + [l.y1 for l in after]))
    return area


def render_excerpt(file_name, page_hint, highlight="", zoom=2.0, marks=None, fallback_marks=None):
    """The cited passage of a book, cropped from the printed page(s): {page, label, pages,
    chapter, heading, matched, precise, crops: [{page, label, png, width, height}]}. A passage
    that runs onto the next page is shown from both pages.

    With `marks` (the words the answer relies on, from highlightSpans.js) the crop is the whole
    paragraph(s) holding those words and only the words are highlighted; without them, or when
    none is found on the page, `fallback_marks` (the closest clauses by shared words) are tried,
    then the cited lines are cropped and highlighted as before."""
    path = _book_path(file_name)
    if not path:
        return {"error": "Book not found"}
    try:
        hint = int(page_hint)
    except (TypeError, ValueError):
        hint = 1
    zoom = max(1.0, min(float(zoom or 2.0), MAX_ZOOM))
    with fitz.open(path) as doc:
        if not 1 <= hint <= doc.page_count:
            return {"error": "Page out of range"}
        # The stored page can be the page before the passage (a chunk runs on).
        best, best_rects = hint, []
        if highlight:
            for number in [hint, hint + 1, hint - 1, hint + 2]:
                if 1 <= number <= doc.page_count:
                    rects = _passage_rects(doc[number - 1], highlight)
                    if len(rects) > len(best_rects):
                        best, best_rects = number, rects
        page = doc[best - 1]
        lines = _text_lines(page)
        result = {
            "page": best,
            "label": page.get_label() or str(best),
            "pages": doc.page_count,
            "chapter": _running_head(lines, page.rect.height),
            "heading": "",
            "matched": bool(best_rects),
            "crops": [],
        }
        if not best_rects:
            return result
        result["precise"] = False
        following = doc[best] if best < doc.page_count else None
        runs_on = following is not None and max(r.y1 for r in best_rects) > page.rect.height * 0.7
        more = [r for r in _passage_rects(following, highlight) if r.y0 < following.rect.height * 0.45] if runs_on else []

        # The paragraphs holding the words relied on, with just those words highlighted.
        for marks in (marks, fallback_marks):
            if not marks:
                continue
            line_gap = 16
            pieces = []
            here = _mark_rects(page, marks, min(r.y0 for r in best_rects) - line_gap, max(r.y1 for r in best_rects) + line_gap)
            if here:
                pieces.append((page, best, here))
            if more:
                there = _mark_rects(following, marks, 0, max(r.y1 for r in more) + line_gap)
                if there:
                    pieces.append((following, best + 1, there))
            if pieces:
                result["precise"] = True
                first_page, _, first_marks = pieces[0]
                first_lines = _text_lines(first_page)
                for target, number, rects in pieces:
                    area = _paragraph_area(target, rects)
                    if target is pieces[0][0]:
                        result["heading"] = _heading_above(first_lines, area.y0, _body_size(first_lines), first_page.rect.height)
                    png, width, height = _crop(target, [area], zoom, highlight=rects)
                    result["crops"].append({"page": number, "label": target.get_label() or str(number),
                                            "width": width, "height": height,
                                            "png": base64.b64encode(png).decode("ascii")})
                if pieces[0][1] != best:
                    result["page"], result["label"] = pieces[0][1], result["crops"][0]["label"]
                    result["chapter"] = _running_head(first_lines, first_page.rect.height) or result["chapter"]
                return result

        # The running head and the page number are not part of the passage.
        body_rects = [r for r in best_rects if r.y1 > page.rect.height * RUNNING_HEAD_ZONE and r.y0 < page.rect.height * FOOTER_ZONE
                      and not (r.y0 > page.rect.height * 0.85 and r.width < page.rect.width * 0.2)] or best_rects
        result["heading"] = _heading_above(lines, min(r.y0 for r in body_rects), _body_size(lines), page.rect.height)
        png, width, height = _crop(page, body_rects, zoom)
        result["crops"].append({"page": best, "label": result["label"], "width": width, "height": height,
                                "png": base64.b64encode(png).decode("ascii")})
        # The passage continues at the top of the next page.
        if more:
            png, width, height = _crop(following, more, zoom)
            result["crops"].append({"page": best + 1, "label": following.get_label() or str(best + 1),
                                    "width": width, "height": height,
                                    "png": base64.b64encode(png).decode("ascii")})
        return result


# ---------- THE CITED PAGE WITH THE PAGES EITHER SIDE ----------
#
# The reader sees the cited page whole, as printed, with the words the answer relies on
# highlighted, plus the page before and the page after it for context. Never more: the book
# itself is not sent.

WINDOW_PAGES_BEFORE = 1
WINDOW_PAGES_AFTER = 1


_PRINTED_NO = re.compile(r"^\s*(\d{1,4}(?:\.\d{1,4})?|[ivxlc]{1,7})\s*$", re.IGNORECASE)


def _printed_label(page, fallback):
    """The page number printed in the page's footer (or header), else `fallback`."""
    try:
        height = page.rect.height
        for x0, y0, x1, y1, text, *_ in sorted(page.get_text("blocks"), key=lambda b: -b[3]):
            if y0 < height * 0.9 and y1 > height * 0.08:
                continue
            match = _PRINTED_NO.match(text or "")
            if match:
                return match.group(1)
    except Exception:
        pass
    return fallback


def render_window(file_name, page_hint, highlight="", zoom=1.6, marks=None, fallback_marks=None):
    """{page, label, pages, chapter, heading, precise, matched, window: [{page, label, cited,
    width, height, first_hit, png}]}: the cited page (located as render_excerpt does) and its
    neighbours, rendered whole. On the cited page the marked words are highlighted (else the
    closest clauses, else the cited lines); `first_hit` is where the first highlight starts, as
    a share of the page height, so the viewer can open the page there."""
    path = _book_path(file_name)
    if not path:
        return {"error": "Book not found"}
    try:
        hint = int(page_hint)
    except (TypeError, ValueError):
        hint = 1
    zoom = max(1.0, min(float(zoom or 1.6), MAX_ZOOM))
    with fitz.open(path) as doc:
        if not 1 <= hint <= doc.page_count:
            return {"error": "Page out of range"}
        best, best_rects = hint, []
        if highlight:
            for number in [hint, hint + 1, hint - 1, hint + 2]:
                if 1 <= number <= doc.page_count:
                    rects = _passage_rects(doc[number - 1], highlight)
                    if len(rects) > len(best_rects):
                        best, best_rects = number, rects
        page = doc[best - 1]
        lines = _text_lines(page)
        marked = {}
        precise = False
        if best_rects:
            following = doc[best] if best < doc.page_count else None
            runs_on = following is not None and max(r.y1 for r in best_rects) > page.rect.height * 0.7
            more = [r for r in _passage_rects(following, highlight) if r.y0 < following.rect.height * 0.45] if runs_on else []
            line_gap = 16
            for candidate in (marks, fallback_marks):
                if not candidate:
                    continue
                here = _mark_rects(page, candidate, min(r.y0 for r in best_rects) - line_gap, max(r.y1 for r in best_rects) + line_gap)
                there = _mark_rects(following, candidate, 0, max(r.y1 for r in more) + line_gap) if more else []
                if here or there:
                    if here:
                        marked[best] = here
                    if there:
                        marked[best + 1] = there
                    precise = True
                    break
            if not marked:
                body = [r for r in best_rects if r.y1 > page.rect.height * RUNNING_HEAD_ZONE and r.y0 < page.rect.height * FOOTER_ZONE
                        and not (r.y0 > page.rect.height * 0.85 and r.width < page.rect.width * 0.2)] or best_rects
                marked[best] = body
                if more:
                    marked[best + 1] = more
        first_rects = marked.get(best) or best_rects
        result = {
            "page": best,
            "label": _printed_label(page, page.get_label() or str(best)),
            "pages": doc.page_count,
            "chapter": _running_head(lines, page.rect.height),
            "heading": _heading_above(lines, min(r.y0 for r in first_rects), _body_size(lines), page.rect.height) if first_rects else "",
            "matched": bool(best_rects),
            "precise": precise,
            "window": [],
        }
        for number in range(max(1, best - WINDOW_PAGES_BEFORE), min(doc.page_count, best + WINDOW_PAGES_AFTER) + 1):
            pg = doc[number - 1]
            rects = marked.get(number) or []
            for rect in rects:
                annot = pg.add_highlight_annot(rect)
                annot.set_colors(stroke=HIGHLIGHT_RGB)
                annot.set_opacity(0.45)
                annot.update()
            pix = pg.get_pixmap(matrix=fitz.Matrix(zoom, zoom), annots=True, alpha=False)
            result["window"].append({
                "page": number,
                "label": _printed_label(pg, pg.get_label() or str(number)),
                "cited": number == best,
                "width": pix.width,
                "height": pix.height,
                "first_hit": round(min(r.y0 for r in rects) / pg.rect.height, 4) if rects else None,
                "png": base64.b64encode(pix.tobytes("png")).decode("ascii"),
            })
        return result


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) > 1 and sys.argv[1] == "--window":
        out = render_window(sys.argv[2], sys.argv[3], sys.argv[4] if len(sys.argv) > 4 else "")
        for item in out.get("window", []):
            png = item.pop("png")
            if len(sys.argv) > 5:
                with open(f"{sys.argv[5]}_{item['page']}.png", "wb") as f:
                    f.write(base64.b64decode(png))
        print(out)
        sys.exit(0)
    if len(sys.argv) > 1 and sys.argv[1] == "--excerpt":
        out = render_excerpt(sys.argv[2], sys.argv[3], sys.argv[4] if len(sys.argv) > 4 else "")
        for i, crop in enumerate(out.get("crops", [])):
            if len(sys.argv) > 5:
                with open(f"{sys.argv[5]}_{i}.png", "wb") as f:
                    f.write(base64.b64decode(crop.pop("png")))
            else:
                crop.pop("png")
        print(out)
        sys.exit(0)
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
