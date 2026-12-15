"""
build_book_catalogue.py

Reads the CLA book PDFs (books/ folder) and writes embedding/book_catalogue.json:

  - title, author, edition, publisher and ISBN of each book (from its title and imprint pages),
    so a book is cited as "Dr. K R Chandratre, Legal Doctrines & Principles (2026 ed.)" and the
    catalogue can list every book;
  - the printed page label of every PDF page ("129" for PDF page 173), so a citation can give the
    page number the reader sees in print;
  - the pages that are only lists (contents, table of cases, index). A search hit on one of those
    pages merely names a case or topic and points elsewhere; it is never a source for an answer.

    python embedding/build_book_catalogue.py [books_dir]

The books index stores page_number as the 1-based PDF page, which is what this file is keyed by.
"""

import json
import os
import re
import sys

try:
    import pymupdf as fitz  # PyMuPDF
except ImportError:  # older PyMuPDF releases
    import fitz

_HERE = os.path.dirname(os.path.abspath(__file__))
OUT_PATH = os.path.join(_HERE, "book_catalogue.json")

LEADER_RE = re.compile(r"(?:\.\s?){4,}|(?:\.\s{1,3}){4,}")
LIST_HEADINGS = ("table of cases", "contents", "subject index", "index", "table of statutes", "list of cases")


def is_list_page(text, label=""):
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    if len(lines) < 6:
        return False
    leaders = sum(1 for l in lines if LEADER_RE.search(l))
    # Entries that end in a paragraph or page reference: "Bentley Stevens v Jones ... 4.9"
    refs = sum(1 for l in lines if re.search(r"(?:\.\s*){2,}\s*\d+(?:\.\d+)?\s*$", l))
    head = " ".join(lines[:3]).lower()
    headed = any(h in head for h in LIST_HEADINGS)
    ratio = (leaders + refs) / len(lines)
    front_or_back = not str(label).isdigit()
    if headed or front_or_back:
        return ratio >= 0.12
    # A numbered body page is excluded only when it is almost entirely a list (an index page
    # with Arabic numbering); a chapter's opening synopsis page also starts the chapter's text.
    return ratio >= 0.6


def title_case(raw):
    small = {"and", "of", "its", "the", "&", "in", "for"}
    words = raw.split()
    return " ".join(w if (i and w.lower() in small) else (w if not w.isupper() else w.capitalize()) for i, w in enumerate(words))


FOLIO_RE = re.compile(r"^(?:\d{1,2}\.\d{1,3}|\d{1,4}|[ivxlc]{1,7})$", re.IGNORECASE)


def printed_folio(page):
    """The page number printed in the footer ("3.9" = chapter 3, page 9), read from the bottom
    of the page only, so a paragraph number in the text is never taken for it."""
    height = page.rect.height
    for x0, y0, x1, y1, text, *_ in sorted(page.get_text("blocks"), key=lambda b: -b[1]):
        if y0 < height * 0.88:
            break
        value = " ".join(str(text).split())
        if FOLIO_RE.match(value):
            return value
    return None


def describe(path):
    doc = fitz.open(path)
    file_name = os.path.basename(path)
    front = " ".join(" ".join(doc[i].get_text().split()) for i in range(min(4, doc.page_count)))
    author = re.search(r"(Dr\.?\s+[A-Z](?:\.?\s*[A-Z])?\.?\s+[A-Z][a-z]+)", front)
    edition = re.search(r"(\d{4})\s+EDITION", front, re.IGNORECASE)
    isbn = re.search(r"ISBN[:\s]*([\d\-]{10,})", front)
    publisher = re.search(r"Published by\s*:?\s*(Corporate Law Adviser[^)]*\))", front)
    stem = re.sub(r"_PRINT(?:\s*\(\d+\))?\.pdf$", "", file_name, flags=re.IGNORECASE)
    title = stem.replace("It's", "Its")
    labels, list_pages = {}, []
    for i in range(doc.page_count):
        page = doc[i]
        label = printed_folio(page) or page.get_label() or str(i + 1)
        labels[str(i + 1)] = label
        # Front and back matter is told apart by the PDF's own label (roman / numeric).
        if is_list_page(page.get_text(), page.get_label() or str(i + 1)):
            list_pages.append(i + 1)
    return {
        "file_name": file_name,
        "title": title_case(title) if title.isupper() else title,
        "author": " ".join(author.group(1).replace(".", ". ").split()).replace(". ", " ").replace("Dr ", "Dr. ") if author else None,
        "edition": edition.group(1) if edition else None,
        "isbn": isbn.group(1) if isbn else None,
        "publisher": publisher.group(1) if publisher else "Corporate Law Adviser",
        "pages": doc.page_count,
        "page_labels": labels,
        "list_pages": list_pages,
    }


def main():
    books_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(_HERE), "books")
    books = []
    for name in sorted(os.listdir(books_dir)):
        if name.lower().endswith(".pdf"):
            info = describe(os.path.join(books_dir, name))
            books.append(info)
            print(f"{info['title']!r} by {info['author']}, {info['edition']} ed., {info['pages']} pages, "
                  f"{len(info['list_pages'])} list pages", file=sys.stderr)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump({"books": books}, f, ensure_ascii=False, indent=1)
    print(OUT_PATH)


if __name__ == "__main__":
    main()
