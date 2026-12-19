"""
newer_amendments.py

The consolidated text of an instrument in the Legislation table carries the amendments made up
to the date recorded in its footnotes (legislation_catalogue.json, "last_amended"). An amendment
notified after that date is in the database only as its own notification ("SEBI (Buy-Back of
Securities) (Amendment) Regulations, 2026"), and a similarity search for the question does not
always bring it back. Without it an answer quotes the older text as the law.

For each instrument cited from the Legislation table this finds, in the collection catalogue
(cla_catalogue.json, built from the CLA Online API listing), the amendment notifications of that
instrument dated after its text, and reads their passages from the index by parent id (a filtered
query: a few chunks, no similarity search).

Used through the search worker action "newer_amendments".
"""

import re
import sys
from datetime import date, datetime

import catalogue
from search_documents import (_PROBE_VECTOR, as_search_result, describe_db_chunk, forget_index_hosts,
                              get_pinecone_db_index)

ORDINALS = ("first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth "
            "fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth").split()
MAX_AMENDMENTS_PER_INSTRUMENT = 3
MAX_INSTRUMENTS = 4  # instruments whose amendment passages are read; dates are looked up for all
UNDATED_LOOKBACK_YEARS = 2
CHUNKS_PER_AMENDMENT = 8
YEAR_RE = re.compile(r"\b((?:19|20)\d{2})\b")


def base_title(title):
    """The instrument a title names, without its year and without the amendment words:
    "Securities and Exchange Board of India (Buy-Back of Securities) (Second Amendment)
    Regulations, 2024" and "SECURITIES AND EXCHANGE BOARD OF INDIA (BUY-BACK OF SECURITIES)
    REGULATIONS, 2018" both give "sebi buy back of securities regulations"."""
    text = str(title or "").lower()
    text = re.sub(r"securities\s+and\s+exchange\s+board\s+of\s+india", "sebi", text)
    text = re.sub(r"reserve\s+bank\s+of\s+india", "rbi", text)
    text = YEAR_RE.sub(" ", text)
    text = re.sub(r"[^a-z0-9]+", " ", text)
    words = [w for w in text.split() if w not in ORDINALS and w not in ("amendment", "amendments", "the", "no")]
    return " ".join(words)


def notified_on(rec):
    """The date printed on a notification ("1st July 2026"), else the date it was published."""
    match = re.match(r"\s*(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s+(\d{4})", str(rec.get("date_text") or ""))
    if match:
        try:
            return datetime.strptime(" ".join(match.groups()), "%d %B %Y").date().isoformat()
        except ValueError:
            pass
    return str(rec.get("date") or "")[:10]


def is_amendment_title(title):
    return bool(re.search(r"\bamendment\b", str(title or ""), re.I))


def find_newer(instruments, records=None, today=None):
    """[{title, last_amended}] -> {title: [catalogue record, ...]} of the amendment notifications
    of each instrument notified after `last_amended`, newest first. An instrument whose text
    records no amendment date is checked for the last two years."""
    records = records if records is not None else (catalogue.load().get("records") or [])
    today = today or date.today()
    recent = f"{today.year - UNDATED_LOOKBACK_YEARS}{today.isoformat()[4:]}"
    found, wanted = {}, {}
    for item in instruments or []:
        title = (item or {}).get("title")
        key = base_title(title)
        if not title or not key or title in found:
            continue
        last = str((item or {}).get("last_amended") or "")[:10]
        years = YEAR_RE.findall(str(title))
        found[title] = []
        wanted.setdefault(key, []).append({
            "title": title, "last": last if re.fullmatch(r"\d{4}-\d{2}-\d{2}", last) else recent,
            "year": int(years[-1]) if years else None})
    if not wanted:
        return found
    for rec in records:
        if rec.get("t") != "Notifications" or not is_amendment_title(rec.get("title")):
            continue
        specs = wanted.get(base_title(rec.get("title")))
        issued = notified_on(rec)
        if not specs or not issued:
            continue
        rec_years = YEAR_RE.findall(str(rec.get("title")))
        for spec in specs:
            # An amendment of 2013 amends the 1998 Regulations, not the 2018 ones that replaced them.
            if issued <= spec["last"] or (spec["year"] and rec_years and int(rec_years[-1]) < spec["year"]):
                continue
            found[spec["title"]].append(rec)
    for title in found:
        found[title] = sorted(found[title], key=notified_on, reverse=True)[:MAX_AMENDMENTS_PER_INSTRUMENT]
    return found


def newer_amendment_passages(instruments):
    """{"amendments": {title: [{title, date, number, parent_id}]}, "passages": [search results]}."""
    found = find_newer(instruments)
    summary = {title: [{"title": r.get("title"), "date": r.get("date"), "date_text": r.get("date_text"),
                        "number": r.get("number"), "parent_id": r.get("id")} for r in recs]
               for title, recs in found.items()}
    by_parent = {}
    for title, recs in [(t, r) for t, r in found.items() if r][:MAX_INSTRUMENTS]:
        for rec in recs:
            try:
                by_parent[int(rec["id"])] = (title, rec)
            except (TypeError, ValueError, KeyError):
                continue
    passages = []
    index = get_pinecone_db_index() if by_parent else None
    if index is not None:
        try:
            res = index.query(vector=_PROBE_VECTOR, top_k=min(100, len(by_parent) * CHUNKS_PER_AMENDMENT), include_metadata=True,
                              filter={"source_table": {"$eq": "Notifications"}, "parent_id": {"$in": list(by_parent)},
                                      "chunk_index": {"$lt": CHUNKS_PER_AMENDMENT}})
            matches = res.matches or []
        except Exception as e:
            sys.stderr.write(f"[Newer amendments] passages not read ({e}).\n")
            forget_index_hosts()
            matches = []
        docs = sorted((describe_db_chunk(m.id, m.metadata) for m in matches),
                      key=lambda d: (str(d.get("parent_id")), d.get("chunk_index") or 0))
        for doc in docs:
            try:
                title, rec = by_parent[int(doc.get("parent_id"))]
            except (TypeError, ValueError, KeyError):
                continue
            result = as_search_result(doc, 1.0)
            result["doc_date"] = rec.get("date") or doc.get("doc_date")
            result["is_amendment"] = True
            result["newer_than_text"] = True
            result["governing_instrument"] = title
            result["amendment_lookup"] = True
            passages.append(result)
    return {"amendments": summary, "passages": passages}
