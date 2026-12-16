"""
catalogue.py

A local catalogue of every record the CLA Online API lists (articles, case law, circulars,
notifications and expert queries) plus the CLA books, so questions that need a COMPLETE list can
be answered completely:

    "what resources of Dr Chandratre are in your database"   -> every book and article by him
    "summarise the amendments in corporate laws for December 2026" -> every notification and
                                                                       circular dated that month

Vector search cannot do this: it returns the few passages most similar to the question, and the
index has no author field and stores dates as text (no range filter). The API listing has both,
so the catalogue is built from it (no Pinecone reads) and kept on disk as cla_catalogue.json.

    python embedding/catalogue.py build      # (re)build from the API, about a minute
    python embedding/catalogue.py query '{"author": "chandratre"}'

The backend refreshes the file after the nightly sync (backend/dbSync/service.js) and on start
when it is older than a day.
"""

import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
CATALOGUE_PATH = os.path.join(_HERE, "cla_catalogue.json")
BOOKS_PATH = os.path.join(_HERE, "book_catalogue.json")
IST = timezone(timedelta(minutes=330))

# API operation -> (source_table as in Pinecone, id field that equals the Pinecone parent_id)
LISTINGS = [
    ("SearchArticles", "Articles", "ID"),
    ("SearchNotifications", "Notifications", "Id"),
    ("SearchCirculars", "Circular", "id"),
    ("SearchQueries", "Query", "ID"),
    ("SearchCaseLaws", "CaseLaws", "id"),
]

_EPOCH_RE = re.compile(r"/Date\((-?\d+)")


def _epoch_ms(value):
    match = _EPOCH_RE.search(str(value or ""))
    return int(match.group(1)) if match else None


def _clean(value, limit=400):
    text = " ".join(str(value or "").split())
    return text[:limit] if text else None


def _date_from_ms(ms):
    """The API sends IST wall-clock time as epoch ms (see sync_from_api.py)."""
    if ms is None or ms <= 0:
        return None
    dt = datetime.fromtimestamp(ms / 1000, tz=timezone.utc).replace(tzinfo=None)
    return dt.strftime("%Y-%m-%d") if dt.year > 1901 else None


def _entry(table, item, id_field):
    date_ms = (_epoch_ms(item.get("NotificationDate_new")) or _epoch_ms(item.get("CircDate_new"))
               or _epoch_ms(item.get("Judgement_date_new")))
    date = _date_from_ms(date_ms)
    if not date and table in ("Articles", "Query"):
        year = _clean(item.get("IssueYear"), 4)
        date = f"{year}-01-01" if year and year.isdigit() else None
    return {
        "t": table,
        "id": int(item.get(id_field)) if str(item.get(id_field) or "").isdigit() else item.get(id_field),
        "title": _clean(item.get("Title") or item.get("Versus"), 300),
        "author": _clean(item.get("Author"), 160),
        "date": date,
        "date_text": _clean(item.get("NotificationDate") or item.get("CircDate") or item.get("Date_of_Judgement")
                            or " ".join(filter(None, [item.get("IssueMonth"), item.get("IssueYear")])), 60),
        "number": _clean(item.get("NotificationNo") or item.get("CircNo") or item.get("Citation"), 160),
        "type": _clean(item.get("Type") or item.get("Category"), 80),
        "subject": _clean(item.get("Subject"), 120),
        "court": _clean(item.get("CourtName"), 120),
        "vol": _clean(item.get("Vol"), 20),
        "year": _clean(item.get("IssueYear"), 4),
        "file": _clean(item.get("FileName"), 80),
    }


def build():
    sys.path.insert(0, _HERE)
    import sync_from_api as api_mod
    api = api_mod.ClaApiClient(api_mod.CLA_API_BASE_URL, api_mod.CLA_API_CLIENT_ID, api_mod.CLA_API_CLIENT_SECRET)
    records = []
    counts = {}
    try:
        for op, table, id_field in LISTINGS:
            n = 0
            for items, _total in api.iter_search(op):
                for item in items:
                    records.append(_entry(table, item, id_field))
                    n += 1
            counts[table] = n
            sys.stderr.write(f"[catalogue] {table}: {n}\n")
        # Section numbers and headings of legislation, for pinpoint citations.
        try:
            import legislation_sections
            sys.stderr.write(f"[catalogue] legislation sections: {legislation_sections.build(api)} files\n")
        except Exception as error:  # the catalogue itself is still written
            sys.stderr.write(f"[catalogue] legislation sections not rebuilt: {error}\n")
    finally:
        api.close()
    payload = {"built_at": datetime.now(IST).isoformat(timespec="seconds"), "counts": counts, "records": records}
    tmp = CATALOGUE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, CATALOGUE_PATH)
    global _CATALOGUE
    _CATALOGUE = None
    return {"built_at": payload["built_at"], "counts": counts}


# ---------- QUERY ----------

_CATALOGUE = None
_CATALOGUE_MTIME = None
_BOOKS = None


def load():
    global _CATALOGUE, _CATALOGUE_MTIME
    try:
        mtime = os.path.getmtime(CATALOGUE_PATH)
    except OSError:
        return {"records": [], "counts": {}, "built_at": None}
    if _CATALOGUE is None or mtime != _CATALOGUE_MTIME:
        with open(CATALOGUE_PATH, encoding="utf-8") as f:
            _CATALOGUE = json.load(f)
        _CATALOGUE_MTIME = mtime
    return _CATALOGUE


_AUTHORS = None
_AUTHORS_MTIME = None


def _author_text(value):
    author = _clean(value or "", 160) or ""
    # Co-authors are joined by a bullet in the source data ("A • B").
    return re.sub(r"\s*[\u2022\u00b7\ufffd]\s*", ", ", author).strip(" ,")


def record_author(table, record_id, file_name=None, title=None):
    """The author recorded in the catalogue for one record (articles, expert queries), or None.
    The search index and the catalogue number records differently, so the record's file name
    (e.g. 2015_112.htm) is the key, then the id, then the exact title."""
    global _AUTHORS, _AUTHORS_MTIME
    data = load()
    if _AUTHORS is None or _AUTHORS_MTIME != _CATALOGUE_MTIME:
        _AUTHORS = {}
        for r in data.get("records", []):
            author = _author_text(r.get("author"))
            if not author:
                continue
            t = str(r.get("t") or "").lower().rstrip("s")
            if r.get("file"):
                _AUTHORS[("file", t, str(r["file"]).lower())] = author
            _AUTHORS[("id", t, str(r.get("id")))] = author
            if r.get("title"):
                _AUTHORS[("title", t, _norm(r["title"]))] = author
        _AUTHORS_MTIME = _CATALOGUE_MTIME
    t = str(table or "").lower().rstrip("s")
    keys = []
    if file_name:
        keys.append(("file", t, str(file_name).lower()))
    if title:
        keys.append(("title", t, _norm(title)))
    keys.append(("id", t, str(record_id)))
    for key in keys:
        if key in _AUTHORS:
            return _AUTHORS[key]
    return None


def books():
    global _BOOKS
    if _BOOKS is None:
        try:
            with open(BOOKS_PATH, encoding="utf-8") as f:
                _BOOKS = json.load(f)
        except Exception:
            _BOOKS = {"books": []}
    return _BOOKS.get("books", [])


TABLE_ALIASES = {
    "article": "Articles", "articles": "Articles",
    "notification": "Notifications", "notifications": "Notifications",
    "circular": "Circular", "circulars": "Circular", "notice": "Circular",
    "query": "Query", "queries": "Query", "expert query": "Query",
    "caselaw": "CaseLaws", "caselaws": "CaseLaws", "case": "CaseLaws", "cases": "CaseLaws", "case law": "CaseLaws",
}


def _norm(text):
    return re.sub(r"[^a-z0-9]+", " ", str(text or "").lower()).strip()


def _author_matches(wanted, author):
    """'Dr K R Chandratre' matches 'K.R. CHANDRATRE', 'Dr. K. R. Chandratre & X': the surname
    (longest word) must appear, and any other words given must too."""
    have = _norm(author)
    if not have:
        return False
    words = [w for w in _norm(wanted).split() if w not in ("dr", "mr", "ms", "mrs", "prof", "adv", "ca", "cs")]
    if not words:
        return False
    surname = max(words, key=len)
    if surname not in have.split():
        return False
    initials = [w for w in words if w != surname]
    have_words = set(have.split())
    have_initials = {w[0] for w in have_words}
    return all((w in have_words) or (len(w) <= 2 and all(c in have_initials for c in w)) for w in initials)


def query(params):
    """Filters the catalogue. params: tables [..], author, date_from, date_to (YYYY-MM-DD),
    title_contains, subject_contains, limit. Returns {"total", "items", "books", "counts", "built_at"}."""
    cat = load()
    tables = [TABLE_ALIASES.get(str(t).lower(), t) for t in (params.get("tables") or [])]
    tables = [t for t in tables if t and t.lower() not in ("book", "books", "all")]
    author = params.get("author")
    date_from = params.get("date_from")
    date_to = params.get("date_to")
    title_words = _norm(params.get("title_contains")).split()
    subject_words = _norm(params.get("subject_contains")).split()
    limit = max(1, min(int(params.get("limit") or 60), 300))

    items = []
    for rec in cat.get("records", []):
        if tables and rec["t"] not in tables:
            continue
        if author and not _author_matches(author, rec.get("author")):
            continue
        if (date_from or date_to):
            if not rec.get("date"):
                continue
            if date_from and rec["date"] < date_from:
                continue
            if date_to and rec["date"] > date_to:
                continue
        if title_words and not all(w in _norm(rec.get("title")) for w in title_words):
            continue
        if subject_words and not all(w in _norm(f"{rec.get('subject')} {rec.get('type')}") for w in subject_words):
            continue
        items.append(rec)

    items.sort(key=lambda r: (r.get("date") or "", str(r.get("id"))), reverse=True)
    want_books = (not tables) or any(str(t).lower() in ("book", "books") for t in (params.get("tables") or []))
    matched_books = []
    if want_books and not (date_from or date_to) and not subject_words:
        for book in books():
            if author and not _author_matches(author, book.get("author")):
                continue
            if title_words and not all(w in _norm(book.get("title")) for w in title_words):
                continue
            matched_books.append(book)
    by_table = {}
    for rec in items:
        by_table[rec["t"]] = by_table.get(rec["t"], 0) + 1
    return {
        "total": len(items),
        "by_table": by_table,
        "items": items[:limit],
        "books": matched_books,
        "built_at": cat.get("built_at"),
        "counts": cat.get("counts", {}),
    }


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    command = sys.argv[1] if len(sys.argv) > 1 else "build"
    if command == "build":
        started = time.time()
        result = build()
        result["seconds"] = round(time.time() - started, 1)
        print(json.dumps(result))
    elif command == "query":
        print(json.dumps(query(json.loads(sys.argv[2] if len(sys.argv) > 2 else "{}")), ensure_ascii=False, indent=1)[:6000])
