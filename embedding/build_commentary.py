"""CLA's commentary on the Companies Act, 2013 as it is laid out on CLA Online.

The search index holds the commentary as plain text, which loses its headings, its lists and the
links between a footnote number and its footnote. This reads the commentary's own HTML (the
export in pg_query_cache/) and writes commentary_texts.json, which the source page uses to show
the whole section with working footnotes, and the other sections of its chapter:

  {"records": {"88": {"no": "62", "title": ..., "chapter": "IV", "complete": false, "text": ...}},
   "chapters": [{"no": "IV", "title": ..., "ids": ["69", ...]}]}

In "text" a line is a paragraph, "## " opens a heading, "• " a list item. A footnote number in the
text is the single character U+E000 + n and the start of footnote n is U+E400 + n, so both survive
as one character each. `complete` is false where the export itself stops short (8,000 characters).

    python build_commentary.py
"""
import json
import os
import pickle
import re
from html.parser import HTMLParser

HERE = os.path.dirname(os.path.abspath(__file__))
SOURCE = os.path.join(HERE, "pg_query_cache", "CLASE_Commentary.pkl")
TARGET = os.path.join(HERE, "commentary_texts.json")
EXPORT_LIMIT = 8000
REF_BASE, NOTE_BASE = 0xE000, 0xE400

CHAPTERS = [
    ("I", "Preliminary", 1, 2), ("II", "Incorporation of company and matters incidental thereto", 3, 22),
    ("III", "Prospectus and allotment of securities", 23, 42), ("IV", "Share capital and debentures", 43, 72),
    ("V", "Acceptance of deposits by companies", 73, 76), ("VI", "Registration of charges", 77, 87),
    ("VII", "Management and administration", 88, 122), ("VIII", "Declaration and payment of dividend", 123, 127),
    ("IX", "Accounts of companies", 128, 138), ("X", "Audit and auditors", 139, 148),
    ("XI", "Appointment and qualifications of directors", 149, 172), ("XII", "Meetings of Board and its powers", 173, 195),
    ("XIII", "Appointment and remuneration of managerial personnel", 196, 205),
    ("XIV", "Inspection, inquiry and investigation", 206, 229),
    ("XV", "Compromises, arrangements and amalgamations", 230, 240),
    ("XVI", "Prevention of oppression and mismanagement", 241, 246), ("XVII", "Registered valuers", 247, 247),
    ("XVIII", "Removal of names of companies from the register of companies", 248, 252),
    ("XIX", "Revival and rehabilitation of sick companies", 253, 269), ("XX", "Winding up", 270, 365),
    ("XXI", "Companies authorised to register under this Act", 366, 378),
    ("XXII", "Companies incorporated outside India", 379, 393), ("XXIII", "Government companies", 394, 395),
    ("XXIV", "Registration offices and fees", 396, 404), ("XXV", "Companies to furnish information or statistics", 405, 405),
    ("XXVI", "Nidhis", 406, 406), ("XXVII", "National Company Law Tribunal and Appellate Tribunal", 407, 434),
    ("XXVIII", "Special courts", 435, 446), ("XXIX", "Miscellaneous", 447, 470),
]

BLOCKS = {"p", "div", "h1", "h2", "h3", "h4", "ul", "ol", "li", "blockquote", "table", "tr", "hr", "br", "address"}


class _Text(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.lines, self.line, self.prefix = [], "", ""
        self.hidden, self.div_stack = 0, []
        self.in_ref = False

    def flush(self):
        body = re.sub(r"\s+", " ", self.line).strip()
        if body:
            self.lines.append(self.prefix + body)
        self.line, self.prefix = "", ""

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "div":
            # Left over from pasting into the CLA editor: a hidden second copy of the text.
            hide = "left: -10000px" in (a.get("style") or "")
            self.div_stack.append(hide)
            self.hidden += hide
        if tag in BLOCKS:
            self.flush()
            if tag in ("h1", "h2", "h3", "h4"):
                self.prefix = "## "
            elif tag == "li":
                self.prefix = "• "
        if tag == "td" and self.line.strip():
            self.line += " | "
        if tag == "a" and not self.hidden:
            ref = re.search(r"^#(\d{1,3})$", a.get("href") or "")
            name = re.fullmatch(r"\d{1,3}", a.get("name") or a.get("id") or "")
            if ref:
                self.line += chr(REF_BASE + int(ref.group(1)))
                self.in_ref = True
            elif name:
                self.line += chr(NOTE_BASE + int(name.group(0)))

    def handle_endtag(self, tag):
        if tag == "a":
            self.in_ref = False
        if tag in BLOCKS and tag != "br":
            self.flush()
        if tag == "div" and self.div_stack:
            self.hidden -= self.div_stack.pop()

    def handle_data(self, data):
        # The number inside a footnote link is the link itself.
        if self.hidden or self.in_ref:
            return
        self.line += data


def html_to_text(html, cut=False):
    if cut:
        # A tag broken off at the end of a cut export.
        html = re.sub(r"<[^<>]*$", "", html)
    parser = _Text()
    parser.feed(html)
    parser.close()
    parser.flush()
    out = []
    for line in parser.lines:
        if re.search(r"All rights reserved with Jus Scriptum", line, re.I):
            continue
        # "<strong>Overview</strong>" on a line of its own is a heading.
        if re.fullmatch(r"(?:Overview|Analogous Law|FOOTNOTES?|Footnotes?|Guide Notes|Comments?)\s*:?", line):
            line = "## " + line.rstrip(" :")
        # "1. Enforced w.e.f." after its anchor: the number is shown by the link.
        line = re.sub(r"([\ue400-\ue7ff])\s*\d{1,3}\.?\s*", r"\1", line)
        if out and out[-1] == line:
            continue
        out.append(line)
    return "\n".join(out)


def section_number(label):
    m = re.search(r"\bsec(?:tion|\.)?\s*(\d{1,3}[A-Z]{0,2})", str(label or ""), re.I)
    return m.group(1) if m else None


def chapter_of(no):
    n = int(re.match(r"\d+", no).group(0)) if no else None
    return next((c[0] for c in CHAPTERS if n and c[2] <= n <= c[3]), None)


def main():
    with open(SOURCE, "rb") as fh:
        rows = pickle.load(fh)
    records = {}
    for r in rows:
        no = section_number(r["sections"])
        if not no or not r["raw_text"]:
            continue
        cut = len(r["raw_text"]) >= EXPORT_LIMIT
        text = html_to_text(r["raw_text"], cut)
        # Footnote numbers without their footnotes: the end of the section is missing too (the
        # export was cut at its limit and tidied afterwards).
        refs = {ord(c) - 0xE000 for c in text if 0xE000 < ord(c) < 0xE400}
        notes = {ord(c) - 0xE400 for c in text if 0xE400 < ord(c) < 0xE800}
        cut = cut or bool(refs - notes)
        records[str(r["record_id"])] = {
            "no": no, "title": re.sub(r"\s+", " ", str(r["doc_title"] or "")).strip().rstrip("."),
            "chapter": chapter_of(no), "complete": not cut, "text": text,
        }
    order = lambda i: (int(re.match(r"\d+", records[i]["no"]).group(0)), records[i]["no"], int(i))
    chapters = []
    for no, title, _, _ in CHAPTERS:
        ids = sorted((i for i, r in records.items() if r["chapter"] == no), key=order)
        if ids:
            chapters.append({"no": no, "title": title, "ids": ids})
    with open(TARGET, "w", encoding="utf-8", newline="\n") as fh:
        json.dump({"records": records, "chapters": chapters}, fh, ensure_ascii=False, separators=(",", ":"))
    print(f"{len(records)} sections, {sum(1 for r in records.values() if not r['complete'])} cut in the export, "
          f"{len(chapters)} chapters, {os.path.getsize(TARGET) // 1024} KB")


if __name__ == "__main__":
    main()
