"""
html_pdf.py

Lays out an exported answer (simple HTML: headings, paragraphs, lists, a sources list) as an A4
PDF with PyMuPDF's Story, so "Download as PDF" gives the reader a real file instead of a print
dialog. Used through search_documents.py action "html_to_pdf".
"""

import base64
import io
import re

try:
    import pymupdf as fitz
except ImportError:
    import fitz

A4 = fitz.paper_rect("a4")
MARGIN = 56  # points (about 20 mm)

CSS = """
* { font-family: serif; }
body { font-size: 11.5pt; line-height: 1.45; color: #1d1d1b; }
h1 { font-size: 17pt; margin: 0 0 2pt 0; }
h2 { font-size: 13.5pt; margin: 14pt 0 4pt 0; }
h3 { font-size: 12pt; margin: 10pt 0 3pt 0; }
p { margin: 0 0 7pt 0; }
li { margin: 0 0 4pt 0; }
sup { font-size: 7.5pt; color: #7a5c1e; }
.exported { color: #6b665c; font-size: 9.5pt; font-style: italic; margin: 0 0 12pt 0; }
.q { background-color: #f6f3ec; padding: 6pt; margin: 0 0 12pt 0; }
.note { font-style: italic; color: #6b665c; font-size: 10pt; }
.sources { font-size: 10pt; }
blockquote { font-style: italic; margin: 4pt 0 4pt 12pt; }
"""


def _body(html):
    """The part of the document between <body> and </body>, without scripts and styles."""
    html = re.sub(r"(?is)<(script|style)\b.*?</\1>", "", str(html or ""))
    m = re.search(r"(?is)<body[^>]*>(.*)</body>", html)
    body = m.group(1) if m else html
    # The page header becomes a title line and a muted "Exported ..." line.
    body = re.sub(r"(?is)<header>\s*<h1>(.*?)</h1>\s*<p>(.*?)</p>\s*</header>",
                  r'<h1>\1</h1><p class="exported">\2</p>', body)
    # The sources carry their own [n] numbers: no list numbering on top.
    def sources(m):
        inner = re.sub(r"(?is)</?ol[^>]*>", "", m.group(1))
        inner = re.sub(r"(?is)<li[^>]*>", "<p>", inner).replace("</li>", "</p>")
        return f'<div class="sources">{inner}</div>'
    body = re.sub(r'(?is)<section class="sources">(.*?)</section>', sources, body)
    return body


def html_to_pdf(html, title="CLA Online — Research note"):
    story = fitz.Story(html=_body(html), user_css=CSS)
    buffer = io.BytesIO()
    writer = fitz.DocumentWriter(buffer)
    where = A4 + (MARGIN, MARGIN, -MARGIN, -MARGIN)
    more = True
    while more:
        device = writer.begin_page(A4)
        more, _ = story.place(where)
        story.draw(device)
        writer.end_page()
    writer.close()
    # Page numbers and the document title.
    doc = fitz.open("pdf", buffer.getvalue())
    for number, page in enumerate(doc, start=1):
        page.insert_text((MARGIN, A4.height - 28), f"CLA Online  |  page {number} of {doc.page_count}",
                         fontsize=8, fontname="tiro", color=(0.45, 0.43, 0.4))
    doc.set_metadata({"title": title, "creator": "CLA Online", "producer": "CLA Online"})
    data = doc.tobytes(garbage=3, deflate=True)
    doc.close()
    return {"pdf": base64.b64encode(data).decode("ascii")}
