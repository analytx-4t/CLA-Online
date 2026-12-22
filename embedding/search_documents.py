"""
search_documents.py

Unified Pure Dual-Pinecone Vector Retrieval Engine:
1. Pinecone DB Index ('cla-online-db') - Structured Legal Data (Articles, CaseLaws, Circulars, Legislation, Notifications, Query, CLASE Commentary, CLASE Procedures) [171,500+ vectors]
2. Pinecone Books Index ('cla-online') - Unstructured Legal Documents (CLA Books & Publications PDFs) [17,500+ vectors]

Zero SQL/PostgreSQL/ODBC Dependencies.
All chunks, metadata, and citation details are served directly via Pinecone vector databases.
Embedding Model: text-embedding-3-small (1536 dimensions)
"""

import os
import re
import json
import sys
import time
import inspect
import threading
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
from urllib.parse import quote
from dotenv import load_dotenv
from pinecone import Pinecone

# Load environment variables
_root_env = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), '.env')
if os.path.exists(_root_env):
    load_dotenv(_root_env)
else:
    load_dotenv()

# ---------- ENVIRONMENT & PINECONE CONFIGURATION ----------

PINECONE_API_KEY = os.getenv("PINECONE_API_KEY", "")
PINECONE_DB_INDEX_NAME = os.getenv("PINECONE_DB_INDEX_NAME", "cla-online-db")
PINECONE_INDEX_NAME = os.getenv("PINECONE_INDEX_NAME", "cla-online")

EMBEDDING_MODEL = os.getenv("EMBEDDING_MODEL", "text-embedding-3-small")
EMBEDDING_DIMENSIONS = int(os.getenv("EMBEDDING_DIMENSIONS", "1536"))

_openai_client = None
_pc_client = None
_pinecone_db_index = None
_pinecone_books_index = None


class _BoundedCache(dict):
    """The embedding cache of a long-lived worker: oldest entries go once it is full."""

    def __init__(self, limit):
        super().__init__()
        self.limit = limit

    def __setitem__(self, key, value):
        if key not in self and len(self) >= self.limit:
            try:
                del self[next(iter(self))]
            except (StopIteration, KeyError, RuntimeError):
                pass
        super().__setitem__(key, value)


_embed_cache = _BoundedCache(int(os.getenv("EMBED_CACHE_ENTRIES", "1500")))


def get_openai_client():
    global _openai_client
    if _openai_client is None:
        api_key = os.getenv("OPENAI_API_KEY")
        if not api_key:
            raise ValueError("OPENAI_API_KEY environment variable is not set.")
        # Imported here: the import takes about two seconds and source lookups never embed.
        from openai import OpenAI
        _openai_client = OpenAI(api_key=api_key)
    return _openai_client


def get_pc_client():
    global _pc_client
    if _pc_client is None:
        if not PINECONE_API_KEY:
            raise ValueError("PINECONE_API_KEY environment variable is not set.")
        _pc_client = Pinecone(api_key=PINECONE_API_KEY)
    return _pc_client


# This script runs once per request, and opening an index by name costs a control-plane
# round trip (2-3 seconds) to look up its host. The host never changes for the life of an
# index, so it is remembered on disk and the index is opened by host from then on.
_INDEX_HOSTS_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".index_hosts.json")


def _read_index_hosts():
    try:
        with open(_INDEX_HOSTS_PATH, encoding="utf-8") as f:
            hosts = json.load(f)
        return hosts if isinstance(hosts, dict) else {}
    except Exception:
        return {}


def _write_index_hosts(hosts):
    try:
        tmp_path = f"{_INDEX_HOSTS_PATH}.{os.getpid()}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(hosts, f)
        os.replace(tmp_path, _INDEX_HOSTS_PATH)
    except Exception:
        pass  # the cache is only a speed-up


def forget_index_hosts():
    """Called after a failed Pinecone request so the next run looks the hosts up afresh."""
    try:
        os.remove(_INDEX_HOSTS_PATH)
    except OSError:
        pass


def _open_index(name):
    pc = get_pc_client()
    hosts = _read_index_hosts()
    host = hosts.get(name)
    if not host:
        host = pc.describe_index(name).host
        hosts[name] = host
        _write_index_hosts(hosts)
    return _TimedIndex(pc.Index(host=host))


# ---------- LATENCY: TIMEOUTS, RETRIES AND PARALLEL QUERIES ----------
#
# None of this changes what a search returns: the same queries are sent and their results are
# merged in the same order. It only stops one slow network call from holding up a question.

# A Pinecone query normally takes 0.25-2 s. One that has not answered in this long is stalled
# (a dead pooled connection) and is sent again; the repeat returns the same matches.
PINECONE_QUERY_TIMEOUT_S = float(os.getenv("PINECONE_QUERY_TIMEOUT_S", "12"))
PINECONE_QUERY_ATTEMPTS = 2


class _TimedIndex:
    """A Pinecone index whose queries have a timeout and are retried once. Everything else is
    passed through to the client's own index object."""

    def __init__(self, index):
        self._index = index
        try:
            params = inspect.signature(index.query).parameters
        except (TypeError, ValueError):
            params = {}
        # Pinecone 10 takes `timeout`; older clients take `_request_timeout`.
        self._timeout_kw = "timeout" if "timeout" in params else ("_request_timeout" if "_request_timeout" in params or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()) else None)

    def query(self, **kwargs):
        if self._timeout_kw and self._timeout_kw not in kwargs:
            kwargs[self._timeout_kw] = PINECONE_QUERY_TIMEOUT_S
        last_error = RuntimeError("Pinecone query was not sent.")
        for attempt in range(PINECONE_QUERY_ATTEMPTS):
            try:
                return self._index.query(**kwargs)
            except TypeError:
                if not self._timeout_kw or self._timeout_kw not in kwargs:
                    raise
                # This client version does not take the timeout argument: query without it.
                kwargs.pop(self._timeout_kw, None)
                self._timeout_kw = None
                return self._index.query(**kwargs)
            except Exception as e:  # timeouts and dropped connections: the query is sent again
                last_error = e
                if attempt + 1 < PINECONE_QUERY_ATTEMPTS:
                    sys.stderr.write(f"[Pinecone] Query failed ({type(e).__name__}: {str(e)[:160]}); retrying.\n")
        raise last_error

    def __getattr__(self, name):
        return getattr(self._index, name)


# Independent Pinecone queries of one search run side by side on these pools. A parallel_map
# called on a first-level thread uses the second pool; one called on a second-level thread runs
# inline. No thread ever waits on work queued behind itself, so the pools cannot deadlock.
_IO_THREADS = int(os.getenv("SEARCH_IO_THREADS", "24"))
_IO_POOLS = [
    ThreadPoolExecutor(max_workers=_IO_THREADS, thread_name_prefix="search-io"),
    ThreadPoolExecutor(max_workers=_IO_THREADS, thread_name_prefix="search-io-nested"),
]
_io_local = threading.local()


def parallel_map(fn, items):
    """[fn(item) for item in items], with the calls made concurrently. Results come back in the
    order of `items`, and an exception is raised as the sequential loop would raise it."""
    items = list(items)
    depth = getattr(_io_local, "depth", 0)
    if len(items) <= 1 or depth >= len(_IO_POOLS):
        return [fn(item) for item in items]

    def run(item):
        _io_local.depth = depth + 1
        try:
            return fn(item)
        finally:
            _io_local.depth = 0

    futures = [_IO_POOLS[depth].submit(run, item) for item in items]
    return [future.result() for future in futures]


def run_in_background(fn, *args):
    """Starts fn(*args) on the first-level pool and returns its Future (call .result() later).
    For use by a request thread only, under the same nesting rule as parallel_map."""
    if getattr(_io_local, "depth", 0) != 0:
        raise RuntimeError("run_in_background is for request threads only.")

    def run():
        _io_local.depth = 1
        try:
            return fn(*args)
        finally:
            _io_local.depth = 0

    return _IO_POOLS[0].submit(run)


def get_pinecone_db_index():
    """Returns the Pinecone index for structured legal tables (cla-online-db)."""
    global _pinecone_db_index
    if _pinecone_db_index is None:
        try:
            _pinecone_db_index = _open_index(PINECONE_DB_INDEX_NAME)
        except Exception as e:
            sys.stderr.write(f"[Pinecone Error] Failed to connect to DB index '{PINECONE_DB_INDEX_NAME}': {e}\n")
            _pinecone_db_index = None
    return _pinecone_db_index


def get_pinecone_books_index():
    """Returns the Pinecone index for unstructured CLA books/PDFs (cla-online)."""
    global _pinecone_books_index
    if _pinecone_books_index is None:
        try:
            _pinecone_books_index = _open_index(PINECONE_INDEX_NAME)
        except Exception as e:
            sys.stderr.write(f"[Pinecone Error] Failed to connect to Books index '{PINECONE_INDEX_NAME}': {e}\n")
            _pinecone_books_index = None
    return _pinecone_books_index


# ---------- CHUNK HEADERS, TITLES & LEGISLATION LABELS ----------

_LEGISLATION_LABELS = None
_LABELS_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "legislation_labels.json")


def get_legislation_labels():
    """file name (lower case) -> {"title", "type"} for every legislation file.

    Many legislation vectors were indexed with another Act's title (the bulk load joined the
    file text to the wrong row). The stored file name is right, so the title is corrected from
    this map whenever a legislation chunk is read. Built by build_legislation_labels.py."""
    global _LEGISLATION_LABELS
    if _LEGISLATION_LABELS is None:
        try:
            with open(_LABELS_PATH, encoding="utf-8") as f:
                _LEGISLATION_LABELS = json.load(f)
        except Exception as e:
            sys.stderr.write(f"[Legislation Labels] {_LABELS_PATH} not loaded ({e}); titles are used as indexed.\n")
            _LEGISLATION_LABELS = {}
    return _LEGISLATION_LABELS


_LEGISLATION_CATALOGUE = None
_LEGISLATION_CATALOGUE_MTIME = None
_CATALOGUE_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "legislation_catalogue.json")


def get_legislation_catalogue():
    """file name (lower case) -> {"year", "last_amended", ...}: the currency of each legislation
    file, read from the amendment notes in its text. Built by build_legislation_catalogue.py.
    Missing file: legislation is served without those two fields."""
    global _LEGISLATION_CATALOGUE, _LEGISLATION_CATALOGUE_MTIME
    try:
        mtime = os.path.getmtime(_CATALOGUE_PATH)
    except OSError:
        mtime = None
    # Re-read when the nightly sync has refreshed it (the search worker runs for days).
    if _LEGISLATION_CATALOGUE is None or (mtime is not None and mtime != _LEGISLATION_CATALOGUE_MTIME):
        try:
            with open(_CATALOGUE_PATH, encoding="utf-8") as f:
                _LEGISLATION_CATALOGUE = json.load(f)
        except Exception:
            _LEGISLATION_CATALOGUE = {}
        _LEGISLATION_CATALOGUE_MTIME = mtime
    return _LEGISLATION_CATALOGUE


def split_chunk_header(text):
    """Indexed chunks start with a one-off context header, "[Source | Key: value | ...]\n".
    Returns (fields, body). The header can itself contain "]" (case citations) and line
    breaks (chapter headings), so it ends at the first "]" that closes a line."""
    text = str(text or "")
    if not text.startswith("["):
        return {}, text
    end = text.find("]\n")
    if end == -1:
        if not text.rstrip().endswith("]"):
            return {}, text
        end = len(text.rstrip()) - 1
    fields = {}
    for part in text[1:end].split(" | "):
        key, sep, value = part.partition(": ")
        if sep and key.strip() and key.strip() not in fields:
            fields[key.strip()] = " ".join(value.split())
    return fields, text[end + 1:].lstrip("\r\n")


def clean_title(source_table, title):
    """Collapse whitespace and repair case names stored without spaces ("A Ltd.v.B Ltd.")."""
    title = " ".join(str(title or "").split())
    if title and "case" in str(source_table or "").lower():
        if not re.search(r"\s(?:v|vs|versus)\.?\s", title, re.IGNORECASE):
            title = re.sub(r"(?<=[A-Za-z.)])\s*(v\.|V\.)\s*(?=[A-Z(])", r" \1 ", title, count=1)
        title = " ".join(title.split())
    return title


def describe_db_chunk(vector_id, meta, keep_history=False):
    """One structured-index vector -> the fields the backend needs, with the legislation title
    corrected and the context header separated from the passage text. `keep_history` keeps the
    amendment footnotes in the text (the source view shows the record whole, footnotes included)."""
    meta = meta or {}
    source_table = meta.get("source_table") or "Unknown"
    record_id = meta.get("record_id")
    if isinstance(record_id, float) and record_id.is_integer():
        record_id = int(record_id)
    parent_id = meta.get("parent_id")
    if isinstance(parent_id, float) and parent_id.is_integer():
        parent_id = int(parent_id)
    chunk_index = meta.get("chunk_index")
    if isinstance(chunk_index, float):
        chunk_index = int(chunk_index)

    stored_text = meta.get("chunk_text") or meta.get("text") or meta.get("raw_text") or ""
    header, body = split_chunk_header(stored_text)
    file_name = meta.get("file_name") or header.get("File") or None

    doc_title = meta.get("doc_title") or header.get("Title") or header.get("Versus")
    law_title = meta.get("law_title")
    instrument_type = None
    chunk_text = stored_text

    if source_table == "Legislation":
        label = get_legislation_labels().get(str(file_name or "").strip().lower())
        if label:
            doc_title = label["title"]
            law_title = label["title"]
            instrument_type = label.get("type")
            # Rebuild the header: the indexed one names the wrong Act and chapter.
            parts = ["Legislation", f"Title: {doc_title}"]
            if file_name:
                parts.append(f"File: {file_name}")
            if header.get("Section"):
                parts.append(f"Section: {header['Section']}")
            chunk_text = "[" + " | ".join(parts) + "]\n" + body

    doc_title = clean_title(source_table, doc_title) or f"{source_table} #{record_id}"
    sections = meta.get("sections") or header.get("Sections") or None
    currency = (get_legislation_catalogue().get(str(file_name or "").strip().lower()) or {}) if source_table == "Legislation" else {}

    # The footnotes at the end of a legislation file record superseded wording ("Prior to
    # substitution it read as ..."). That text is cut off: it is not the law in force.
    amendment_history = False
    history = (currency.get("history") or {}).get(str(record_id))
    if history and chunk_index is not None:
        if chunk_index > history["chunk"]:
            amendment_history = True
        elif chunk_index == history["chunk"]:
            if history["offset"] <= 0:
                amendment_history = True
            elif not keep_history:
                header_part = chunk_text[:len(chunk_text) - len(body)] if chunk_text.endswith(body) else ""
                body = body[:history["offset"]].rstrip()
                chunk_text = header_part + body

    return {
        "embedding_id": str(vector_id),
        "source_table": source_table,
        "record_id": record_id if record_id is not None else str(vector_id),
        "parent_id": parent_id if parent_id is not None else record_id,
        "chunk_index": chunk_index if chunk_index is not None else 0,
        "chunk_text": chunk_text,
        "chunk_body": body,
        "section_label": header.get("Section") or None,
        "category": meta.get("category") or header.get("Category") or source_table,
        "subject": meta.get("subject") or header.get("Subject") or None,
        "sections": sections,
        "doc_title": doc_title,
        "law_title": law_title or doc_title,
        "instrument_type": instrument_type,
        # A legislation file that is not in the labels map may still carry another Act's title.
        "title_verified": source_table != "Legislation" or instrument_type is not None or bool(
            get_legislation_labels().get(str(file_name or "").strip().lower())),
        # Currency of a legislation file: the year in its title and the latest amendment its
        # text records. (Its doc_date is only the date it was loaded.)
        "amendment_history": amendment_history,
        "instrument_year": currency.get("year"),
        "last_amended": currency.get("last_amended"),
        "citation": header.get("Citation") or None,
        "court": header.get("Court") or None,
        "judge": header.get("Judge") or None,
        "file_name": file_name or f"{record_id}.html",
        "doc_date": meta.get("doc_date"),
    }


# ---------- EMBEDDING UTILITY ----------

# Measured on the production server (2026-12-17): the embeddings API answers in about 1 s at
# the median, but one call in five takes 4-12 s and some 35 s or more, and every search waits on
# one. A call that has not answered after EMBED_HEDGE_AFTER_S is therefore sent again alongside
# (a "hedged" request) and whichever answers first is used. Both return the embedding of the same
# text, so the search is unchanged; only the wait is cut.
EMBED_HEDGE_AFTER_S = float(os.getenv("EMBED_HEDGE_AFTER_S", "1.5"))
EMBED_MAX_ATTEMPTS = int(os.getenv("EMBED_MAX_ATTEMPTS", "3"))
EMBED_CALL_TIMEOUT_S = float(os.getenv("EMBED_CALL_TIMEOUT_S", "30"))
_EMBED_POOL = ThreadPoolExecutor(max_workers=int(os.getenv("EMBED_THREADS", "12")), thread_name_prefix="embed")


def create_embeddings(texts):
    """Embeddings of `texts`, in order, with hedged requests (see above). Raises the last error
    when every attempt fails."""
    texts = list(texts)
    client = get_openai_client().with_options(max_retries=0, timeout=EMBED_CALL_TIMEOUT_S)

    def call():
        result = client.embeddings.create(model=EMBEDDING_MODEL, input=texts, dimensions=EMBEDDING_DIMENSIONS)
        return [item.embedding for item in result.data]

    pending = {_EMBED_POOL.submit(call)}
    attempts, last_error = 1, None
    while pending:
        # Wait for an answer; past the hedge delay, send the request again (up to the attempt cap).
        done, pending = wait(pending, timeout=EMBED_HEDGE_AFTER_S * attempts if attempts < EMBED_MAX_ATTEMPTS else None,
                             return_when=FIRST_COMPLETED)
        for future in done:
            try:
                return future.result()
            except Exception as e:
                last_error = e
        if attempts < EMBED_MAX_ATTEMPTS and (not done or not pending):
            attempts += 1
            pending.add(_EMBED_POOL.submit(call))
    raise last_error or RuntimeError("Embedding request failed.")


def embed_query(query_text):
    """Generate query embedding using text-embedding-3-small (1536 dims). Safely returns None on error."""
    cleaned_query = str(query_text or '').strip()[:8000]
    if not cleaned_query:
        cleaned_query = "legal search"
    if cleaned_query in _embed_cache:
        return _embed_cache[cleaned_query]

    try:
        vec = create_embeddings([cleaned_query])[0]
        _embed_cache[cleaned_query] = vec
        return vec
    except Exception as e:
        sys.stderr.write(f"[Embedding Error] OpenAI embedding failed ({e})\n")
        return None


def embed_queries(texts):
    """Embeds several query texts in one API call and caches them, so the per-query
    embed_query() calls that follow are served from the cache."""
    pending = []
    for text in texts:
        cleaned = str(text or '').strip()[:8000]
        if cleaned and cleaned not in _embed_cache and cleaned not in pending:
            pending.append(cleaned)
    if not pending:
        return
    try:
        for text, vector in zip(pending, create_embeddings(pending)):
            _embed_cache[text] = vector
    except Exception as e:
        sys.stderr.write(f"[Embedding Error] Batch embedding failed ({e}); falling back to single calls.\n")


# ---------- PINECONE STRUCTURED DB SEARCH ----------

def as_search_result(doc, score, database_source="Pinecone_DB"):
    """A described chunk in the shape the backend expects from a search."""
    parent_obj = {
        "Title": doc["doc_title"],
        "Category": doc["category"],
        "Subject": doc["subject"] or doc["doc_title"],
        "Sections": doc["sections"] or "General",
        "FileName": doc["file_name"],
        "DocDate": doc["doc_date"],
    }
    child_obj = {
        "FileName": doc["file_name"],
        "Sections": doc["sections"] or "General",
        "Category": doc["category"],
        "Article_Text": doc["chunk_text"],
        "Filetext": doc["chunk_text"],
        "chunk_text": doc["chunk_text"],
    }
    result = dict(doc)
    result.update({
        "author": _catalogue_author(doc["source_table"], doc["record_id"], doc["file_name"], doc["doc_title"]),
        "subject": doc["subject"] or doc["doc_title"],
        "filename": doc["file_name"],
        "score": float(score),
        "database_source": database_source,
        "is_book": False,
        "original": {"child": child_obj, "parent": parent_obj},
    })
    return result


def _source_table_filter(source_filter):
    """Pinecone metadata filter for one table ("Legislation"), every table but one ("!Articles")
    or a set of tables (["Notifications", "Circular"])."""
    if isinstance(source_filter, (list, tuple)):
        tables = [str(t) for t in source_filter if t]
        return {"source_table": {"$in": tables}} if tables else None
    if source_filter and isinstance(source_filter, str):
        if source_filter.startswith("!"):
            return {"source_table": {"$ne": source_filter[1:]}}
        if source_filter.lower() not in ["all", ""]:
            return {"source_table": {"$eq": source_filter}}
    return None


def search_pinecone_db(query_vec, top_k=15, source_filter=None):
    """
    Retrieve top-K chunks from Pinecone structured DB index ('cla-online-db').
    Contains all 8 tables: Articles, CaseLaws, Circular, Legislation, Notifications, Query, CLASE_Commentary, CLASE_Procedure_Details.
    """
    index = get_pinecone_db_index()
    if index is None or query_vec is None:
        return []

    query_params = {
        "vector": query_vec,
        "top_k": top_k,
        "include_metadata": True,
    }
    table_filter = _source_table_filter(source_filter)
    if table_filter:
        query_params["filter"] = table_filter

    try:
        res = index.query(**query_params)
        described = [(describe_db_chunk(match.id, match.metadata), match.score) for match in res.matches]
        # A chunk of a law's amendment history (superseded wording in its footnotes) is not law.
        return [as_search_result(doc, score) for doc, score in described if not doc.get("amendment_history")]
    except Exception as e:
        sys.stderr.write(f"[Pinecone DB Search Error] {e}\n")
        forget_index_hosts()
        return []


# ---------- CLA BOOK CATALOGUE ----------

_BOOK_CATALOGUE = None


def get_book_catalogue():
    """file name (lower case) -> book entry of book_catalogue.json (title, author, edition, the
    printed label of each PDF page and the pages that are only lists). Built by
    build_book_catalogue.py from the PDFs."""
    global _BOOK_CATALOGUE
    if _BOOK_CATALOGUE is None:
        try:
            with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "book_catalogue.json"), encoding="utf-8") as f:
                books = json.load(f).get("books", [])
        except Exception as e:
            sys.stderr.write(f"[Book Catalogue] not loaded ({e}); books are described from the index only.\n")
            books = []
        _BOOK_CATALOGUE = {}
        for book in books:
            book["list_page_set"] = set(book.get("list_pages") or [])
            _BOOK_CATALOGUE[str(book.get("file_name", "")).lower()] = book
    return _BOOK_CATALOGUE


def book_entry(file_name):
    return get_book_catalogue().get(str(file_name or "").strip().lower())


def is_book_list_page(file_name, page_no):
    """True for a contents, table-of-cases or index page: a hit there only names the topic."""
    book = book_entry(file_name)
    try:
        return bool(book) and int(page_no) in book["list_page_set"]
    except (TypeError, ValueError):
        return False


def book_citation_parts(file_name, page_no, fallback_title=None):
    """(title, author, edition, printed page label) of a book page."""
    book = book_entry(file_name) or {}
    title = book.get("title") or re.sub(r"_PRINT(?:\s*\(\d+\))?(?:\.pdf)?$", "", str(fallback_title or file_name or ""), flags=re.IGNORECASE).strip()
    label = (book.get("page_labels") or {}).get(str(page_no)) if page_no is not None else None
    return title, book.get("author"), book.get("edition"), label


# ---------- PINECONE UNSTRUCTURED BOOKS SEARCH ----------

def is_book_stub(text):
    """True for a chapter's opening page ("Chapter 7 Company Secretary Contents Page No."): it
    matches the topic closely and explains nothing."""
    body = re.sub(r"\s+", " ", str(text or "")).strip()
    return len(body) < 250 or bool(re.search(r"Bookmark not defined|Contents\s+Page No", body, re.IGNORECASE))


def search_pinecone_books(query_vec, top_k=8):
    """
    Retrieve top-K chunks from Pinecone unstructured books index ('cla-online').
    Contains CLA Publications & Reference Books with page-level PDF coordinates.
    """
    index = get_pinecone_books_index()
    if index is None or query_vec is None:
        return []

    try:
        # Contents, table-of-cases and index pages are dropped (they only name a case or topic
        # and point elsewhere), so more candidates are read than are returned.
        res = index.query(
            vector=query_vec,
            top_k=min(top_k * 2 + 4, 40),
            include_metadata=True
        )

        results = []
        for match in res.matches:
            if len(results) >= top_k:
                break
            meta = match.metadata or {}
            chunk_text = meta.get("text") or meta.get("raw_text") or meta.get("chunk_text") or ""
            raw_book_name = meta.get("book_name") or meta.get("file_name") or "CLA Reference Book"
            file_name = meta.get("file_name") or (f"{raw_book_name}.pdf" if not str(raw_book_name).endswith(".pdf") else str(raw_book_name))
            page_no = meta.get("page_number") or meta.get("page_no") or 1
            if is_book_list_page(file_name, page_no) or is_book_stub(meta.get("raw_text") or split_chunk_header(chunk_text)[1]):
                continue
            book_name, author, edition, page_label = book_citation_parts(file_name, _as_int(page_no), raw_book_name)
            section_label = meta.get("section_label") or meta.get("source") or f"Page {page_no}"
            s3_url = f"/api/view-pdf?file={quote(file_name)}&page={page_no}#page={page_no}"

            if not chunk_text.startswith("["):
                header_parts = ["CLA Books", f"Book: {book_name}"]
                if author:
                    header_parts.append(f"Author: {author}")
                if page_no:
                    header_parts.append(f"Page: {page_label or page_no}")
                if section_label:
                    header_parts.append(f"Section: {section_label}")
                prefix = "[" + " | ".join(header_parts) + "]\n"
                enriched_text = prefix + chunk_text
            else:
                enriched_text = chunk_text

            parent_obj = {
                "Title": book_name,
                "Category": "Book / PDF (Pinecone)",
                "FileName": file_name,
                "Author": author or "Corporate Law Adviser",
                "Sections": section_label,
            }
            child_obj = {
                "FileName": file_name,
                "Sections": section_label,
                "Category": "Book / PDF (Pinecone)",
                "Article_Text": chunk_text,
                "Filetext": chunk_text,
                "chunk_text": chunk_text,
                "page_number": page_no,
                "s3_url": s3_url,
            }

            results.append({
                "embedding_id": str(match.id),
                "source_table": "CLA Books",
                "record_id": str(match.id),
                "parent_id": page_no,
                "chunk_text": enriched_text,
                "chunk_body": meta.get("raw_text") or split_chunk_header(chunk_text)[1],
                "chunk_index": int(meta.get("chunk_index") or 0),
                "section_label": section_label,
                "category": "Legal Reference Books & Publications",
                "subject": book_name,
                "sections": section_label,
                "doc_title": book_name,
                "law_title": f"{book_name} (p. {page_label or page_no})",
                "file_name": file_name,
                "filename": file_name,
                "page_number": page_no,
                "page_label": page_label,
                "author": author,
                "edition": edition,
                "s3_url": s3_url,
                "is_book": True,
                "doc_date": None,
                "score": float(match.score),
                "database_source": "Pinecone_Books",
                "original": {
                    "child": child_obj,
                    "parent": parent_obj,
                }
            })
        return results
    except Exception as e:
        sys.stderr.write(f"[Pinecone Books Search Error] {e}\n")
        forget_index_hosts()
        return []


# ---------- DUAL RETRIEVAL & PRIORITY BUCKETING ----------

# Candidates handed to the reranker, per kind of source, in order of legal authority:
# the Act / Rules / Regulations, then notifications and circulars (where amendments live),
# then case law, then editorial material (commentary and the CLA books). Articles fill what is left.
PRIMARY_LAW_TOP_K = 12
SECONDARY_TOP_K = 8
# The explanatory tables, each searched on its own with the number of passages read from it:
# searched together, articles took the places of the commentary and of CLA's procedure notes.
SECONDARY_SEARCHES = (("CLASE_Commentary", 5), ("CLASE_Procedure_Details", 5), ("Articles", 6), ("Query", 3))
CANDIDATE_POOL_SIZE = 54
CANDIDATE_POOL_QUOTAS = (
    ("legislation", 12),
    ("notification_circular", 10),
    ("caselaw", 6),
    ("commentary", 5),
    ("article", 5),
    ("procedure", 5),
    ("query", 3),
    ("book", 6),
)


def authority_bucket(chunk):
    table = str(chunk.get("source_table", "")).lower()
    if chunk.get("is_book") or "book" in table:
        return "book"
    if "legis" in table:
        return "legislation"
    if "notif" in table or "circ" in table:
        return "notification_circular"
    if "case" in table:
        return "caselaw"
    if "comm" in table:
        return "commentary"
    if "art" in table:
        return "article"
    return "procedure" if "proc" in table else "query"


def dual_retrieval(query_text, top_k_db=15, top_k_books=8, source_filter=None, inferred_sections=None, primary_act=None,
                   primary_query=None):
    """
    Retrieves from both 'cla-online-db' (structured tables) and 'cla-online' (books).

    The general search runs across every table. On top of it, the legislation table and the
    notification / circular tables are each searched on their own, so the governing provision
    and its amendments are always among the candidates even when articles score higher.
    `primary_query` (the expanded legal query) drives those two searches when it is given.
    """
    raw_sub_queries = re.split(r'(?:\?|\n+|(?:^|\s+)\d+[\.\)]\s*)', str(query_text or ''))
    clean_sub_queries = [q.strip() for q in raw_sub_queries if q and len(q.strip()) > 8]
    search_queries = list(dict.fromkeys([query_text] + clean_sub_queries[:3]))

    all_db_chunks = []
    all_books_chunks = []

    sf = source_filter if isinstance(source_filter, str) else ""
    unrestricted = not sf or sf.lower() in ["all", ""]
    primary_texts = [t for t in dict.fromkeys([str(primary_query or "").strip()[:2000], str(query_text or "").strip()]) if t]
    embed_queries(search_queries + (primary_texts if unrestricted else []))

    # The searches below are independent of one another, so they run concurrently; their hits
    # are put together in the order the searches are listed, exactly as when they ran one by one.
    should_search_books = unrestricted or sf.startswith("!") or any(k in sf.lower() for k in ["pinecone", "book", "cla"])
    db_searches, book_searches = [], []
    for sub_q in search_queries:
        if not sub_q or not sub_q.strip():
            continue

        q_vec = embed_query(sub_q)
        if q_vec is None:
            continue

        # 1. Search Structured Legal DB (cla-online-db)
        db_searches.append((q_vec, top_k_db, source_filter))

        # 2. Search Books & Publications (cla-online)
        if should_search_books:
            book_searches.append(q_vec)

    # 3. Primary law, searched on its own
    if unrestricted:
        for text in primary_texts:
            p_vec = embed_query(text)
            if p_vec is None:
                continue
            db_searches.append((p_vec, PRIMARY_LAW_TOP_K, "Legislation"))
            db_searches.append((p_vec, PRIMARY_LAW_TOP_K, ["Notifications", "Circular"]))
        # 4. Case law and the explanatory material (commentary, procedure notes, articles, expert
        #    queries), each searched on its own: in the search across every table the statute's
        #    many chunks take most places, and these were then missing from answers.
        s_vec = embed_query(primary_texts[0]) if primary_texts else None
        if s_vec is not None:
            db_searches.append((s_vec, SECONDARY_TOP_K, "CaseLaws"))
            for table, count in SECONDARY_SEARCHES:
                db_searches.append((s_vec, count, table))

    tasks = [("db", s) for s in db_searches] + [("books", v) for v in book_searches]

    def run_search(task):
        kind, spec = task
        if kind == "books":
            return search_pinecone_books(spec, top_k=top_k_books)
        vector, k, table_filter = spec
        return search_pinecone_db(vector, top_k=k, source_filter=table_filter)

    for (kind, _), hits in zip(tasks, parallel_map(run_search, tasks)):
        (all_books_chunks if kind == "books" else all_db_chunks).extend(hits)

    # Deduplicate chunks by embedding_id or text fingerprint
    seen_ids = set()
    unique_results = []
    for chunk in all_db_chunks + all_books_chunks:
        cid = chunk.get("embedding_id") or chunk.get("chunk_text")[:80]
        if cid not in seen_ids:
            seen_ids.add(cid)
            unique_results.append(chunk)

    if not unique_results:
        return []

    unique_results.sort(key=lambda x: x.get("score", 0.0), reverse=True)

    buckets = {}
    for chunk in unique_results:
        buckets.setdefault(authority_bucket(chunk), []).append(chunk)

    pool = []
    for bucket_name, quota in CANDIDATE_POOL_QUOTAS:
        pool.extend(buckets.get(bucket_name, [])[:quota])

    # The quotas are also the ceiling: slots left empty by one kind of source are not handed
    # to articles or books, which would otherwise crowd the reranker with secondary material.
    return pool[:CANDIDATE_POOL_SIZE]


# ---------- REASONING AGENT TOOL SEARCHES ----------

# The Reasoning Agent searches one instrument or issue at a time, so each of its searches is a
# single vector query with no instrument scan or definition window. That keeps the Pinecone
# read volume of a search to a handful of chunks.
TOOL_SEARCH_DEFAULT_TOP_K = 6
TOOL_SEARCH_MAX_TOP_K = 10
TOOL_SEARCH_MAX_BATCH = 12
# Up to half of the nearest legislation chunks can be amendment-history footnotes, which are
# dropped, so a database search reads this many candidates (about 1.8 KB each) to fill top_k.
TOOL_SEARCH_DB_FETCH_K = 16


def run_tool_searches(searches):
    """Runs a batch of Reasoning Agent searches in one process.

    Each search is {"tool": "db" | "books", "query": str, "tables": [source_table, ...] | None,
    "top_k": int}. Returns one list of results per search, in the same order. A search that fails
    returns an empty list, so one bad query never fails the batch."""
    searches = [s for s in (searches or []) if isinstance(s, dict)][:TOOL_SEARCH_MAX_BATCH]
    queries = [str(s.get("query") or "").strip()[:2000] for s in searches]
    embed_queries([q for q in queries if q])

    def run_one(pair):
        search, query = pair
        if not query:
            return []
        top_k = max(1, min(int(search.get("top_k") or TOOL_SEARCH_DEFAULT_TOP_K), TOOL_SEARCH_MAX_TOP_K))
        vector = embed_query(query)
        if vector is None:
            return []
        if search.get("tool") == "books":
            return search_pinecone_books(vector, top_k=top_k)
        tables = [str(t) for t in (search.get("tables") or []) if t]
        fetch_k = max(top_k, TOOL_SEARCH_DB_FETCH_K)
        hits = search_pinecone_db(vector, top_k=fetch_k, source_filter=tables or None)[:top_k]
        try:
            from definition_resolver import stitch_primary_passages
            hits = stitch_primary_passages(hits)
        except Exception as e:
            sys.stderr.write(f"[Tool Search] Provisions left as indexed ({e}).\n")
        return hits

    # The searches of one batch are independent: they run concurrently, results in request order.
    return parallel_map(run_one, list(zip(searches, queries)))


# ---------- CATALOGUE PASSAGES ----------

CATALOGUE_PASSAGE_LIMIT = 40


def catalogue_passages(records, books=None):
    """Citable passages for catalogue entries: the opening chunk of each listed record (its title,
    number, date and first paragraph), read by parent id with a metadata filter, and the title
    page of each listed book. Used when a question needs every item of a list (all notifications
    of a month, every work of an author), which a similarity search cannot guarantee."""
    out = []
    index = get_pinecone_db_index()
    by_table = {}
    for rec in (records or [])[:CATALOGUE_PASSAGE_LIMIT]:
        if isinstance(rec, dict) and rec.get("t") and rec.get("id") is not None:
            by_table.setdefault(rec["t"], []).append(rec)
    for table, recs in by_table.items():
        if index is None:
            break
        ids = []
        for rec in recs:
            try:
                ids.append(int(rec["id"]))
            except (TypeError, ValueError):
                pass
        if not ids:
            continue
        try:
            res = index.query(vector=_PROBE_VECTOR, top_k=min(len(ids) * 2, 200), include_metadata=True,
                              filter={"source_table": {"$eq": table}, "parent_id": {"$in": ids}, "chunk_index": {"$lte": 1}})
        except Exception as e:
            sys.stderr.write(f"[Catalogue] {table} passages not read ({e}).\n")
            forget_index_hosts()
            continue
        first = {}
        for match in res.matches or []:
            doc = describe_db_chunk(match.id, match.metadata)
            pid = _as_int(doc.get("parent_id"))
            if pid is None or doc.get("amendment_history"):
                continue
            if pid not in first or doc["chunk_index"] < first[pid]["chunk_index"]:
                first[pid] = doc
        meta_by_id = {int(r["id"]): r for r in recs if str(r.get("id")).isdigit()}
        for pid in ids:
            doc = first.get(pid)
            if not doc:
                continue
            rec = meta_by_id.get(pid, {})
            result = as_search_result(doc, 1.0)
            result["doc_date"] = rec.get("date") or doc.get("doc_date")
            result["author"] = rec.get("author")
            result["catalogue_entry"] = True
            out.append(result)
    for book in (books or [])[:12]:
        file_name = book.get("file_name")
        title, author, edition, _ = book_citation_parts(file_name, 3, book.get("title"))
        body = (f"{title}, by {author or 'CLA'}, {edition or ''} edition, published by "
                f"{book.get('publisher') or 'Corporate Law Adviser'}. ISBN {book.get('isbn') or '-'}; {book.get('pages') or '?'} pages.")
        out.append({
            "embedding_id": f"book-title|{file_name}",
            "source_table": "CLA Books", "record_id": f"book-title|{file_name}", "parent_id": 3,
            "chunk_text": f"[CLA Books | Book: {title} | Author: {author}]\n{body}", "chunk_body": body,
            "chunk_index": 0, "section_label": "Title page", "category": "Legal Reference Books & Publications",
            "subject": title, "sections": "Title page", "doc_title": title, "law_title": title,
            "file_name": file_name, "filename": file_name, "page_number": 3, "page_label": None,
            "author": author, "edition": edition, "is_book": True, "doc_date": None, "score": 1.0,
            "database_source": "Pinecone_Books", "catalogue_entry": True,
        })
    return out


def book_phrase_passages(phrases, limit=6):
    """Book passages that name one of `phrases` exactly (a case title, a person, a defined
    expression), the pages with most mentions first. Contents, table-of-cases and index pages
    are left out: they name the case and point elsewhere."""
    import book_pages
    out, seen = [], set()
    for phrase in phrases[:4]:
        for hit in book_pages.find_phrase(phrase, skip_page=is_book_list_page, limit=limit):
            key = (hit["file_name"], hit["page"])
            if key in seen:
                continue
            seen.add(key)
            file_name, page_no = hit["file_name"], hit["page"]
            title, author, edition, label = book_citation_parts(file_name, page_no)
            body = book_pages.passage_around(hit["text"], phrase)
            header = f"[CLA Books | Book: {title} | Author: {author} | Page: {label or page_no}]\n"
            out.append({
                "embedding_id": f"book-page|{file_name}|{page_no}",
                "source_table": "CLA Books", "record_id": f"book-page|{file_name}|{page_no}", "parent_id": page_no,
                "chunk_text": header + body, "chunk_body": body, "chunk_index": 0,
                "section_label": f"Page {label or page_no}", "category": "Legal Reference Books & Publications",
                "subject": title, "sections": f"Page {label or page_no}", "doc_title": title,
                "law_title": f"{title} (p. {label or page_no})", "file_name": file_name, "filename": file_name,
                "page_number": page_no, "page_label": label, "author": author, "edition": edition,
                "is_book": True, "doc_date": None, "score": 0.9 + min(hit["hits"], 5) / 100,
                "database_source": "Pinecone_Books", "exact_match": phrase,
            })
            if len(out) >= limit:
                return out
    return out


# ---------- CITATION & SOURCE DETAILS RESOLUTION ----------

# Filter-only lookups still need a query vector; any non-zero one will do.
_PROBE_VECTOR = [0.001] * EMBEDDING_DIMENSIONS
MAX_DOCUMENT_CHUNKS = 1000
LONG_DOCUMENT_WINDOW = 150  # chunks shown either side of a cited chunk in a very long record
LONG_DOCUMENT_MAX_CHUNKS = 6000
HARD_CUT_OVERLAP = 220      # chunks cut mid-sentence repeat up to 200 characters of the previous one
BOOK_PAGES_AROUND = 1       # pages shown before and after the cited book page


def _trim_overlap(previous_body, body):
    """Drop the start of a chunk when it repeats the end of the previous one."""
    limit = min(len(previous_body), len(body), HARD_CUT_OVERLAP)
    for size in range(limit, 19, -1):
        if previous_body.endswith(body[:size]):
            return body[size:]
    return body


def _as_int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _vector_metadata(fetch_result, vector_id):
    vectors = getattr(fetch_result, "vectors", None)
    if vectors is None and isinstance(fetch_result, dict):
        vectors = fetch_result.get("vectors")
    vector = (vectors or {}).get(vector_id)
    if vector is None:
        return {}
    meta = getattr(vector, "metadata", None)
    if meta is None and isinstance(vector, dict):
        meta = vector.get("metadata")
    return meta or {}


def fetch_book_pages(record_id, page_hint=None, file_name=None):
    """The cited book page plus its neighbours, in reading order, from the books index.
    Looked up by the cited chunk's id, or by file name and page for links that only carry those."""
    index = get_pinecone_books_index()
    if index is None or not (record_id or file_name):
        return None

    meta = _vector_metadata(index.fetch(ids=[str(record_id)]), str(record_id)) if record_id else {}
    file_name = meta.get("file_name") or file_name
    page = _as_int(meta.get("page_number") or meta.get("page_no") or page_hint)
    if not file_name or page is None:
        return None

    res = index.query(
        vector=_PROBE_VECTOR, top_k=200, include_metadata=True,
        filter={"file_name": {"$eq": file_name},
                "page_number": {"$gte": page - BOOK_PAGES_AROUND, "$lte": page + BOOK_PAGES_AROUND}})
    rows = []
    for match in res.matches or []:
        m = match.metadata or {}
        rows.append((_as_int(m.get("page_number")) or 0, _as_int(m.get("chunk_index")) or 0, str(match.id), m))
    if not rows:
        if not meta:
            return None
        rows = [(page, _as_int(meta.get("chunk_index")) or 0, str(record_id), meta)]
    rows.sort(key=lambda r: (r[0], r[1]))
    if not meta:
        meta = next((m for page_no, _, _, m in rows if page_no == page), rows[0][3])

    chunks = []
    for page_no, chunk_index, vid, m in rows:
        text = m.get("raw_text") or split_chunk_header(m.get("text") or m.get("chunk_text") or "")[1]
        chunks.append({"id": vid, "index": chunk_index, "page": page_no, "text": text, "full_text": text,
                       "label": f"Page {page_no}"})

    book_name = meta.get("book_name") or re.sub(r"\.pdf$", "", file_name, flags=re.IGNORECASE)
    return {
        "document": {
            "title": book_name, "source_table": "CLA Books", "record_id": str(record_id or ""),
            "file_name": file_name, "is_book": True, "page_number": page,
            "total_pages": _as_int(meta.get("total_pages")),
            "sections": meta.get("section_label") or None,
        },
        "chunks": chunks,
        "complete": False,
    }


def fetch_structured_document(source_table, record_id, focus_indices=None):
    """The chunks of one structured record, in order, with the context headers removed.

    Most records fit in one request and are returned whole. A few statutes run to more than
    MAX_DOCUMENT_CHUNKS chunks: for those, the part around the cited chunks (focus_indices)
    is returned, or the whole record page by page when no cited chunk is known."""
    index = get_pinecone_db_index()
    if index is None or record_id in (None, ""):
        return None

    numeric_id = _as_int(record_id)
    record_filter = {"source_table": {"$eq": source_table},
                     "record_id": {"$eq": numeric_id if numeric_id is not None else record_id}}

    def query(extra_filter=None):
        flt = dict(record_filter)
        if extra_filter:
            flt["chunk_index"] = extra_filter
        res = index.query(vector=_PROBE_VECTOR, top_k=MAX_DOCUMENT_CHUNKS, include_metadata=True, filter=flt)
        return [describe_db_chunk(match.id, match.metadata, keep_history=True) for match in (res.matches or [])]

    described = query()
    if not described:
        return None

    complete = len(described) < MAX_DOCUMENT_CHUNKS
    if not complete:
        # A filter-only query returns an arbitrary MAX_DOCUMENT_CHUNKS of a longer record,
        # so it is read again by chunk position instead.
        focus = sorted({i for i in (_as_int(v) for v in (focus_indices or [])) if i is not None})
        by_id = {}
        if focus:
            for position in focus:
                window = {"$gte": max(0, position - LONG_DOCUMENT_WINDOW), "$lte": position + LONG_DOCUMENT_WINDOW}
                for doc in query(window):
                    by_id[doc["embedding_id"]] = doc
        else:
            start = 0
            while start < LONG_DOCUMENT_MAX_CHUNKS:
                page = query({"$gte": start, "$lte": start + MAX_DOCUMENT_CHUNKS - 1})
                for doc in page:
                    by_id[doc["embedding_id"]] = doc
                if len(page) < MAX_DOCUMENT_CHUNKS:
                    complete = True
                    break
                start += MAX_DOCUMENT_CHUNKS
        if by_id:
            described = list(by_id.values())
    described.sort(key=lambda d: d["chunk_index"])

    chunks, previous_body, previous_index = [], "", None
    for doc in described:
        body = doc["chunk_body"]
        adjacent = previous_index is not None and doc["chunk_index"] == previous_index + 1
        text = _trim_overlap(previous_body, body) if adjacent else body
        previous_body, previous_index = body, doc["chunk_index"]
        chunks.append({"id": doc["embedding_id"], "index": doc["chunk_index"], "text": text,
                       "full_text": body, "label": doc["section_label"]})

    first = described[0]
    return {
        "document": {
            "title": first["doc_title"], "source_table": source_table, "record_id": first["record_id"],
            "parent_id": first["parent_id"], "file_name": first["file_name"], "is_book": False,
            "category": first["category"], "subject": first["subject"], "sections": first["sections"],
            "law_title": first["law_title"], "instrument_type": first["instrument_type"],
            "citation": first["citation"], "court": first["court"], "judge": first["judge"],
            "doc_date": first["doc_date"], "author": _catalogue_author(source_table, first["record_id"], first["file_name"], first["doc_title"]),
        },
        "chunks": chunks,
        "complete": complete,
    }


def _catalogue_author(source_table, record_id, file_name=None, title=None):
    """The author of an article or expert query, from the CLA catalogue (None if unknown)."""
    if not re.search(r"article|query", str(source_table or ""), re.I):
        return None
    try:
        import catalogue
        return catalogue.record_author(source_table, record_id, file_name, title)
    except Exception:
        return None


def fetch_source_details(source_table, record_id, parent_id=None, file_name=None, focus_indices=None):
    """Full text of a cited source, taken from Pinecone: the whole record for the structured
    tables, the cited page and its neighbours for books. None when nothing is indexed."""
    st_lower = str(source_table or "").lower()
    try:
        if "book" in st_lower or "pinecone" in st_lower:
            return fetch_book_pages(record_id, parent_id, file_name)
        return fetch_structured_document(source_table, record_id, focus_indices)
    except Exception as e:
        sys.stderr.write(f"[Citation Lookup Error] {source_table} {record_id}: {e}\n")
        forget_index_hosts()
        return None


# ---------- CLI / STDIN INTERFACE FOR NODE.JS INTEGRATION ----------

def dispatch(payload):
    """Runs one JSON action and returns the response object ({"results": ...} or {"error": ...})."""
    if not isinstance(payload, dict):
        return {"error": "Payload must be a JSON object."}
    action = payload.get("action", "search")

    if action == "ping":
        return {"results": "pong"}
    if action == "get_citation":
        details = fetch_source_details(payload.get("source_table"), payload.get("record_id"), payload.get("parent_id"),
                                       payload.get("file_name"), payload.get("focus_indices"))
        return {"error": "Source not found in the index."} if details is None else {"results": details}
    if action == "resolve_definitions":
        from definition_resolver import resolve_definitions
        return {"results": resolve_definitions(payload.get("terms"), payload.get("primary_act"))}
    if action == "expand_passages":
        from definition_resolver import expand_passages
        return {"results": expand_passages(payload.get("ids"))}
    if action == "tool_search":
        return {"results": run_tool_searches(payload.get("searches"))}
    if action == "catalogue_query":
        import catalogue
        return {"results": catalogue.query(payload.get("params") or {})}
    if action == "catalogue_passages":
        return {"results": catalogue_passages(payload.get("records") or [], payload.get("books") or [])}
    if action == "book_page":
        import book_pages
        return {"results": book_pages.render_page(payload.get("file_name"), payload.get("page"),
                                                  payload.get("highlight") or "", payload.get("zoom") or 2.0)}
    if action == "html_to_pdf":
        import html_pdf
        return {"results": html_pdf.html_to_pdf(payload.get("html") or "", payload.get("title") or "CLA Online — Research note")}
    if action == "book_excerpt":
        import book_pages
        return {"results": book_pages.render_excerpt(payload.get("file_name"), payload.get("page"),
                                                     payload.get("highlight") or "", payload.get("zoom") or 2.0,
                                                     payload.get("marks") or None,
                                                     payload.get("fallback_marks") or None)}
    if action == "book_phrase_passages":
        return {"results": book_phrase_passages(payload.get("phrases") or [], payload.get("limit") or 6)}
    if action == "legislation_provisions":
        import legislation_sections
        return {"results": legislation_sections.provisions_for(payload.get("items") or [])}
    if action == "newer_amendments":
        import newer_amendments
        return {"results": newer_amendments.newer_amendment_passages(payload.get("instruments") or [])}
    if action == "record_full_text":
        import full_text
        return {"results": full_text.record_full_text(payload.get("source_table"), payload.get("parent_id"))}
    if action == "book_window":
        import book_pages
        return {"results": book_pages.render_window(payload.get("file_name"), payload.get("page"),
                                                    payload.get("highlight") or "", payload.get("zoom") or 1.6,
                                                    payload.get("marks") or None,
                                                    payload.get("fallback_marks") or None)}
    if action == "locate_book_passage":
        import book_pages
        return {"results": book_pages.locate_passage(payload.get("file_name"), payload.get("page"),
                                                     payload.get("text") or "")}

    query = payload.get("query", "")
    top_k = payload.get("top_k", 10)
    source_filter = payload.get("source_filter")
    inferred_sections = payload.get("inferred_sections", [])
    primary_act = payload.get("primary_act", None)

    from definition_resolver import place_definitions, resolve_all_definitions, stitch_primary_passages
    from instrument_retrieval import named_instruments, with_governing_instruments
    # The statutory definitions do not depend on the search results (only their placement
    # does), so they are read while the search runs.
    defined_terms = payload.get("defined_terms") or []
    definitions_future = run_in_background(
        resolve_all_definitions, defined_terms, primary_act, named_instruments(None, payload.get("keywords"))
    ) if defined_terms else None

    results = dual_retrieval(
        query_text=query,
        top_k_db=top_k,
        top_k_books=8,
        source_filter=source_filter,
        inferred_sections=inferred_sections,
        primary_act=primary_act,
        primary_query=payload.get("primary_query")
    )
    if not source_filter:
        results = with_governing_instruments(
            results, get_pinecone_db_index(), primary_act, payload.get("keywords"),
            [query, payload.get("primary_query")],
            question=payload.get("question"), inferred_sections=inferred_sections)
    try:
        results = stitch_primary_passages(results)
    except Exception as e:
        sys.stderr.write(f"[Stitch] Provisions left as indexed ({e}).\n")
    if definitions_future is not None:
        try:
            results = place_definitions(results, definitions_future.result())
        except Exception as e:
            sys.stderr.write(f"[Definitions] Not resolved ({e}).\n")
    return {"results": results}


def handle_json_input():
    raw_input = sys.stdin.read()
    if not raw_input or not raw_input.strip():
        print(json.dumps({"error": "Empty stdin payload"}))
        return
    try:
        payload = json.loads(raw_input)
    except Exception as e:
        print(json.dumps({"error": f"Invalid JSON payload: {e}"}))
        return
    try:
        response = dispatch(payload)
    except Exception as e:
        response = {"error": f"{type(e).__name__}: {e}"}
    print(json.dumps(response, default=str))


def serve():
    """Long-lived worker for the backend (backend/pythonWorker.js).

    Reads one JSON request per line on stdin, {"id": ..., "payload": {...}}, and writes one JSON
    response per line on stdout, {"id": ..., "response": {...}}. Requests run on a thread pool, so
    one slow search never holds up another; the Pinecone connections, the OpenAI client, the
    embedding cache and the label maps stay loaded between requests, which removes the 10-40 s
    start-up a fresh process paid on every search."""
    import threading
    from concurrent.futures import ThreadPoolExecutor

    out = sys.stdout
    # Anything a helper prints must not corrupt the response stream.
    sys.stdout = sys.stderr
    write_lock = threading.Lock()
    pool = ThreadPoolExecutor(max_workers=int(os.getenv("SEARCH_WORKER_THREADS", "8")))

    def reply(request_id, response):
        line = json.dumps({"id": request_id, "response": response}, default=str)
        with write_lock:
            out.write(line + "\n")
            out.flush()

    def run(request_id, payload):
        try:
            reply(request_id, dispatch(payload))
        except Exception as e:
            sys.stderr.write(f"[Worker] {payload.get('action', 'search') if isinstance(payload, dict) else '?'} failed: {e}\n")
            reply(request_id, {"error": f"{type(e).__name__}: {e}"})

    # Everything is imported and connected here, on the main thread, before the first request:
    # importing a C extension (numpy, pulled in by the OpenAI client) on a pool thread while the
    # main thread is blocked reading stdin deadlocks on Windows, and warm connections are the
    # point of the worker anyway.
    try:
        get_openai_client()
        try:
            import numpy  # noqa: F401  (the OpenAI client imports it lazily on first response)
        except ImportError:
            pass
        import definition_resolver  # noqa: F401
        import instrument_retrieval  # noqa: F401
        import catalogue
        catalogue.load()
        try:
            import book_pages
            book_pages.find_phrase("warm up the book text index")
        except ImportError as e:
            sys.stderr.write(f"[Worker] Book page rendering unavailable ({e}).\n")
        get_pinecone_db_index()
        get_pinecone_books_index()
        get_legislation_labels()
        get_legislation_catalogue()
        get_book_catalogue()
    except Exception as e:
        sys.stderr.write(f"[Worker] Warm-up incomplete: {e}\n")
    reply(None, {"ready": True})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except Exception as e:
            sys.stderr.write(f"[Worker] Bad request line: {e}\n")
            continue
        pool.submit(run, message.get("id"), message.get("payload") or {})


def main():
    if "--serve" in sys.argv:
        serve()
        return
    if "--json" in sys.argv:
        handle_json_input()
        return

    query = None
    if len(sys.argv) > 1:
        query = " ".join([arg for arg in sys.argv[1:] if arg != "--json"])

    if not query and not sys.stdin.isatty():
        handle_json_input()
        return

    if not query:
        query = "Whether promoters of a corporate debtor are eligible to file an application for initiation of CIRP under IBC 2016"

    print(f"Executing search for query: {query}", file=sys.stderr)
    results = dual_retrieval(query)
    print(json.dumps(results, indent=2, default=str))


if __name__ == "__main__":
    # The helper modules import this file by name. Without this alias they would load a second
    # copy of it, with its own index connection and its own (empty) embedding cache.
    sys.modules.setdefault("search_documents", sys.modules["__main__"])
    main()
