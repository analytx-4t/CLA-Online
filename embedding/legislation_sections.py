"""
Which section (rule, regulation) a legislation chunk belongs to.

Many legislation files were indexed without their provision numbers: a chunk reads
"Prohibition for buy-back in certain circumstances. (1) No company shall ..." where the Act
prints "70. Prohibition for buy-back ...", and the chunks after it ("(6) Where a company
proposes to buy-back ...") carry no number at all. The CLA API's legislation listing has one
row per provision with its heading and a bookmark holding the number ("h70", "SECTION17"),
so the number can be recovered from the heading that opens the provision.

  build(client)         writes legislation_sections.json from the API listing
  provisions_for(items) {vector_id: {"start": "70", "inside": ["71"]}} for cited chunks:
                        "start" is the provision the chunk begins in, "inside" any that open
                        within it. Reads at most a few neighbouring chunks per record from
                        Pinecone, and remembers every answer on disk.
"""
import json
import os
import re
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
SECTIONS_PATH = os.path.join(HERE, "legislation_sections.json")
CACHE_PATH = os.path.join(HERE, "legislation_provision_cache.json")

BOOKMARK_RE = re.compile(r"^(?:h|section|sec|s|rule|r|reg|regulation|para|p)\.?\s*(\d{1,3}[A-Z]{0,3})$", re.IGNORECASE)
FIRST_WINDOW = 8
SECOND_WINDOW = 24
_lock = threading.Lock()
_sections = None
_patterns = {}
_cache = None


# ---------------------------------------------------------------------------
# The section map
# ---------------------------------------------------------------------------

def rows_to_sections(rows):
    """{file name (lower case): [[number, heading], ...]} in listing order."""
    sections = {}
    for row in rows or []:
        match = BOOKMARK_RE.match(str(row.get("BookMark") or "").strip())
        heading = re.sub(r"\s+", " ", str(row.get("Headings") or "")).strip()
        name = str(row.get("Filename") or "").strip().lower()
        if not match or not heading or not name or len(heading) < 4:
            continue
        sections.setdefault(name, []).append([match.group(1).upper(), heading])
    return sections


def build(client):
    """Fetch the legislation listing and write the section map. Returns the file count."""
    rows = []
    for items, _total in client.iter_search("SearchLegislations"):
        rows.extend(items)
    sections = rows_to_sections(rows)
    if not sections:
        raise RuntimeError("The legislation listing returned no numbered provisions.")
    tmp = SECTIONS_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(sections, handle, ensure_ascii=False)
    os.replace(tmp, SECTIONS_PATH)
    global _sections
    with _lock:
        _sections = sections
        _patterns.clear()
    return len(sections)


_sections_mtime = None


def load_sections():
    """The section map, re-read when the nightly rebuild (another process) replaces it."""
    global _sections, _sections_mtime
    with _lock:
        try:
            mtime = os.path.getmtime(SECTIONS_PATH)
        except OSError:
            mtime = None
        if _sections is None or mtime != _sections_mtime:
            try:
                with open(SECTIONS_PATH, encoding="utf-8") as handle:
                    _sections = json.load(handle)
            except (OSError, ValueError):
                _sections = {}
            _sections_mtime = mtime
            _patterns.clear()
        return _sections


def _fold(text):
    return (str(text or "").replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
            .replace("–", "-").replace("—", "-"))


def _heading_patterns(file_name):
    """[(compiled pattern, number, short)] for the headings of one file."""
    key = str(file_name or "").strip().lower()
    if key in _patterns:
        return _patterns[key]
    patterns = []
    for number, heading in load_sections().get(key, []):
        words = re.findall(r"[\w'\"]+|[^\w\s]", _fold(heading))
        if len(words) < 2 and len(heading) < 12:
            continue  # one short word ("Definitions" is fine, "Fees" is not) matches too much
        body = r"\s*".join(re.escape(w) for w in words)
        short = len([w for w in words if w[0].isalnum()]) < 4
        # A heading opens a provision: it follows the start of the text, a line break, the end
        # of the previous provision or its number ("70. "), and ends with its full stop and
        # a dash, "(1)" or the first sentence.
        patterns.append((re.compile(
            r"(?P<lead>^|\n|[.;:\]]\s*|(?P<num>\d[A-Z]{0,3}\.)\s*|[A-Z]{2,}\s+)\s*(?:\d{0,3}\[)?\s*(?P<h>" + body
            + r")\s*(?P<end>[.:]\s*(?:-|\(1\)|\[|\(a\)|[A-Z])|-|(?:\d{0,3}\[)?\(1\)|[.:]?\s*$)", re.IGNORECASE), number, short))
    numbers = {number for number, _ in load_sections().get(key, [])}
    _patterns[key] = (patterns, numbers)
    return _patterns[key]


def _is_heading(match, short):
    """Rejects a phrase used in a sentence ("... with voting rights. The ..."): a heading
    starts with a capital, and a short one needs its number before it, a line break before
    it, or a dash or "(1)" after it."""
    if not match.group("h")[:1].isupper():
        return False
    if not short:
        return True
    lead, end = match.group("lead") or "", match.group("end") or ""
    return bool(match.group("num")) or lead in ("", "\n") or bool(re.search(r"-|\(1\)|\(a\)", end))


NUMBERED_RE = re.compile(r"(?:^|\n|[.;:\]]\s)\s*(?:\d{0,3}\[)*(\d{1,3}[A-Z]{0,3})\.\s{0,3}(?:\d{0,3}\[)?\s*[A-Z][a-z]")


# "6[142A. Validation for transfer ...": a section inserted by an amendment. The heading list,
# made from the table of contents, does not always have it.
INSERTED_RE = re.compile(r"(?<!\w)\d{1,3}\[\s*(\d{1,3})([A-Z]{0,3})\.\s{0,3}[A-Z][a-z]")


# A chunk often ends with the heading of the next provision: "... corporate.] 1[19[185. Loans to
# directors, etc." or, with a footnote mark run into the number, "1448. Punishment for ...".
LAST_HEADING_RE = re.compile(r"(?:^|\n|[.;:\]]\s?)\s*(?:\d{0,3}\[)*(\d{1,4}[A-Z]{0,3})\.\s{0,3}(?:\d{0,3}\[)*(?P<h>[A-Z][^\n]{3,200})$")


def _stems(text):
    return [w[:4] for w in re.findall(r"[a-z]+", _fold(text).lower()) if len(w) > 2]


def _same_heading(printed, listed):
    """The listing's wording differs a little from the print ("Loan to directors")."""
    a, b = _stems(printed), _stems(listed)
    return bool(a and b) and len(set(a) & set(b)) >= 0.6 * len(set(b))


def openings(body, file_name):
    """[(position, number)] of the provisions that open inside `body`, in order."""
    text = _fold(body)
    patterns, numbers = _heading_patterns(file_name)
    found = {}
    for pattern, number, short in patterns:
        for match in pattern.finditer(text):
            if _is_heading(match, short):
                found.setdefault(match.start("h"), number)
    # "13. Issue of shares ..." counts only when the provision's own heading follows the
    # number: a numbered list inside a form ("1. Institutional Investors") does not.
    heads = {}
    for number, heading in load_sections().get(str(file_name or "").strip().lower(), []):
        heads.setdefault(number, []).append(re.findall(r"\w+", _fold(heading).lower())[:2])
    for match in NUMBERED_RE.finditer(text):
        number = match.group(1)
        following = re.findall(r"\w+", text[match.end(1):match.end(1) + 80].lower())[:2]
        if any(h and following[:len(h)] == h for h in heads.get(number, [])):
            found.setdefault(match.start(), number)
    listed = load_sections().get(str(file_name or "").strip().lower(), [])
    last = LAST_HEADING_RE.search(text.rstrip())
    if last:
        for number in (last.group(1), last.group(1)[1:], last.group(1)[2:]):
            if any(n == number and _same_heading(last.group("h"), heading) for n, heading in listed):
                found.setdefault(last.start(1), number)
                break
    for match in INSERTED_RE.finditer(text):
        base, letters = match.group(1), match.group(2)
        # It has to follow a section of this Act: "142A" after 142, "143" after 142.
        if base + letters not in heads and (base if letters else str(int(base) - 1)) in heads:
            found.setdefault(match.start(), base + letters)
    return sorted(found.items())


# ---------------------------------------------------------------------------
# Cited chunks -> provisions
# ---------------------------------------------------------------------------

def _load_cache():
    global _cache
    if _cache is None:
        try:
            with open(CACHE_PATH, encoding="utf-8") as handle:
                _cache = json.load(handle)
        except (OSError, ValueError):
            _cache = {}
    return _cache


def _save_cache():
    try:
        tmp = CACHE_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(_cache, handle, ensure_ascii=False)
        os.replace(tmp, CACHE_PATH)
    except OSError:
        pass


def _signature(body):
    # The prefix is the version of the lookup: a placement by an older one is made again.
    return "3|" + re.sub(r"\s+", " ", str(body or ""))[:80]


def _neighbours(index, record_id, positions):
    """{chunk_index: body} of the given chunks of one record."""
    from definition_resolver import _PROBE_VECTOR, describe_db_chunk, LEGISLATION_TABLE, _as_int
    positions = sorted({p for p in positions if p >= 0})
    if not positions:
        return {}
    numeric_id = _as_int(record_id)
    res = index.query(
        vector=_PROBE_VECTOR, top_k=len(positions), include_metadata=True,
        filter={"source_table": {"$eq": LEGISLATION_TABLE},
                "record_id": {"$eq": numeric_id if numeric_id is not None else record_id},
                "chunk_index": {"$in": positions}})
    bodies = {}
    for match in res.matches or []:
        doc = describe_db_chunk(match.id, match.metadata)
        if not doc.get("amendment_history"):
            bodies[doc["chunk_index"]] = doc.get("chunk_body") or ""
    return bodies


def provisions_for(items, index=None):
    """`items`: [{"id", "record_id", "chunk_index", "file_name", "body"}] of legislation chunks.
    Returns {id: {"start": number or None, "inside": [numbers]}} for those it could place."""
    cache = _load_cache()
    results, pending = {}, []
    for item in items or []:
        vector_id = str(item.get("id") or "")
        if not vector_id or not load_sections().get(str(item.get("file_name") or "").strip().lower()):
            continue
        hit = cache.get(vector_id)
        if hit and hit.get("sig") == _signature(item.get("body")):
            results[vector_id] = {"start": hit.get("start"), "inside": hit.get("inside") or []}
            continue
        pending.append(item)
    if not pending:
        return results

    if index is None:
        from definition_resolver import get_pinecone_db_index
        index = get_pinecone_db_index()

    # The chunk's own openings settle it when it begins with one; the rest look back.
    need = {}
    for item in pending:
        found = openings(item.get("body"), item.get("file_name"))
        start = found[0][1] if found and found[0][0] < 12 else None
        inside = [number for position, number in found if position >= 12]
        item["_start"], item["_inside"] = start, inside
        if start is None and isinstance(item.get("chunk_index"), int):
            need.setdefault(str(item.get("record_id")), []).append(item)

    for record_id, group in need.items():
        if index is None:
            break
        for lo, hi in ((1, FIRST_WINDOW), (FIRST_WINDOW + 1, SECOND_WINDOW)):
            waiting = [item for item in group if item["_start"] is None]
            if not waiting:
                break
            wanted = {item["chunk_index"] - step for item in waiting for step in range(lo, hi + 1)}
            try:
                bodies = _neighbours(index, record_id, wanted)
            except Exception:
                bodies = {}
            for item in waiting:
                for step in range(lo, hi + 1):
                    body = bodies.get(item["chunk_index"] - step)
                    if body is None:
                        continue
                    found = openings(body, item.get("file_name"))
                    if found:
                        # A listing with one or two headings of a long instrument cannot tell
                        # where the chunks after them belong.
                        listed = load_sections().get(str(item.get("file_name") or "").strip().lower(), [])
                        if len({n for n, _ in listed}) >= 3:
                            item["_start"] = found[-1][1]
                        break

    for item in pending:
        vector_id = str(item.get("id"))
        inside = [n for n in dict.fromkeys(item["_inside"]) if n != item["_start"]]
        if item["_start"] is None and not inside:
            continue
        results[vector_id] = {"start": item["_start"], "inside": inside}
        cache[vector_id] = {"sig": _signature(item.get("body")), "start": item["_start"], "inside": inside}
    with _lock:
        _save_cache()
    return results
