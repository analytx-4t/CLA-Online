"""Which pages belong together in the CLA books.

Every book is a series of questions; the question is printed at the head of each of its pages, and
the PDF outline gives the chapters. This writes book_sections.json, from which the book viewer
opens the whole section (question) a cited passage sits in and lists the rest of its chapter:

  {"<file>.pdf": [{"title": "Right Shares", "no": "4", "part": null, "start": 593, "end": 620,
                   "sections": [{"title": "...", "start": 593, "end": 607}, ...]}]}

    python build_book_sections.py
"""
import json
import os
import re
import sys
from collections import Counter
from concurrent.futures import ProcessPoolExecutor

import fitz

import book_pages

TARGET = os.path.join(os.path.dirname(os.path.abspath(__file__)), "book_sections.json")
LEVEL_RE = re.compile(r"^(?:PART-?(\d+)_)?CH?-?(\d+)[\d.\-]*_(.+)$", re.I)


def chapter_name(entry):
    m = LEVEL_RE.match(entry.strip())
    if not m:
        return None, None, None
    part, no, name = m.groups()
    name = re.sub(r"\s+", " ", re.sub(r"(?<=\w)-(?=[\w&])|_|-(?=&)|(?<=&)-", " ", name)).strip()
    # "CH71.1-7.6": a misprint in the outline of Key Managerial Personnel.
    return (part and str(int(part))), ("7" if no == "71" else str(int(no))), name


def fold(text):
    return re.sub(r"[^a-z0-9]+", "", str(text or "").lower())


def sections_of(doc, start, end, book_head):
    heads, bodies = [], []
    for number in range(start, end + 1):
        page = doc[number - 1]
        head = book_pages._running_head(book_pages._text_lines(page), page.rect.height)
        # Left-hand pages print the book's own title.
        heads.append("" if fold(head) == book_head else head)
        bodies.append(fold(page.get_text("text")))
    known = [i for i, h in enumerate(heads) if h]
    if not known:
        return [{"title": "", "start": start, "end": end}]
    for i, head in enumerate(heads):
        if head:
            continue
        before = next((heads[k] for k in range(i - 1, -1, -1) if heads[k]), "")
        after = next((heads[k] for k in range(i + 1, len(heads)) if heads[k]), "")
        # Between two sections the page belongs to the one it opens: its question is printed on it.
        opens_next = after and fold(after) != fold(before) and fold(after)[:60] in bodies[i]
        heads[i] = after if (not before or opens_next) else before
    out = []
    for i, head in enumerate(heads):
        number = start + i
        if out and fold(head) == fold(out[-1]["title"]):
            out[-1]["end"] = number
        else:
            out.append({"title": head, "start": number, "end": number})
    return out


def book_chapters(name):
    with fitz.open(os.path.join(book_pages.BOOKS_DIR, name)) as doc:
        toc = [(title, page) for level, title, page in doc.get_toc() if level == 1]
        heads = Counter(fold(book_pages._running_head(book_pages._text_lines(doc[i]), doc[i].rect.height))
                        for i in range(60, min(doc.page_count, 180)))
        heads.pop("", None)
        book_head = heads.most_common(1)[0][0] if heads else ""
        chapters = []
        for i, (entry, start) in enumerate(toc):
            part, no, title = chapter_name(entry)
            if not title:
                continue
            end = (toc[i + 1][1] - 1) if i + 1 < len(toc) else doc.page_count
            chapters.append({"title": title, "no": no, "part": part, "start": start, "end": end,
                             "sections": sections_of(doc, start, end, book_head)})
        return chapters


def main():
    names = book_pages._book_files()
    with ProcessPoolExecutor(max_workers=4) as pool:
        result = dict(zip(names, pool.map(book_chapters, names)))
    for name, chapters in result.items():
        spans = [s["end"] - s["start"] + 1 for c in chapters for s in c["sections"]]
        print(f"{name}: {len(chapters)} chapters, {len(spans)} sections, longest {max(spans, default=0)} pages")
    with open(TARGET, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(result, fh, ensure_ascii=False, indent=0)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
