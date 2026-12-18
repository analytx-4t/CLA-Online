"""
full_text.py

The complete text of a record as the CLA Online API holds it.

Most case laws were loaded into the index from their headnotes only (three to five chunks), so
"the complete case law file" read from Pinecone is the headnote. The API returns the whole
judgment (Content.Filetext), which the source view shows below the headnote. Read from the
client's API, not from Pinecone, so it costs no index reads.

Used through the search worker action "record_full_text".
"""

import sys
import threading
from collections import OrderedDict

from sync_from_api import (CLA_API_BASE_URL, CLA_API_CLIENT_ID, CLA_API_CLIENT_SECRET, SOURCES, ClaApiClient,
                           strip_html)

CACHE_SIZE = 40
_cache = OrderedDict()
_lock = threading.Lock()
_client = None


def _api():
    global _client
    if _client is None:
        if not CLA_API_CLIENT_ID or not CLA_API_CLIENT_SECRET:
            raise RuntimeError("CLA API credentials are not configured")
        _client = ClaApiClient(CLA_API_BASE_URL, CLA_API_CLIENT_ID, CLA_API_CLIENT_SECRET)
    return _client


def record_full_text(source_table, parent_id):
    """{"text", "file_name"} for one record, or None. Legislation is not served here: its text
    in the index is already the whole file."""
    spec = SOURCES.get(str(source_table or ""))
    if not spec or spec.get("grouped"):
        return None
    try:
        pid = int(parent_id)
    except (TypeError, ValueError):
        return None
    key = f"{source_table}|{pid}"
    with _lock:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key]
    try:
        data = _api().get_detail(spec["get_op"], pid)
    except Exception as e:
        sys.stderr.write(f"[Full text] {key}: {e}\n")
        return None
    content = (data or {}).get("Content") or {}
    text = strip_html(content.get("Filetext") or "")
    # The publisher's notice at the end of every report is not part of the judgment.
    text = text.replace("© All rights reserved with Jus Scriptum.", "").strip()
    result = {"text": text, "file_name": content.get("FileName")} if text else None
    with _lock:
        _cache[key] = result
        while len(_cache) > CACHE_SIZE:
            _cache.popitem(last=False)
    return result
