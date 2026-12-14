"""Malformed multi-stream search requests are answered with 400 (#14915).

`_search_multi` divides by the number of queries, so a request without any must be refused before
that line, or the handler panics and the client gets no response at all.
"""

from __future__ import annotations

import pytest

from support.client import OpenObserveClient


@pytest.mark.parametrize(
    "body",
    [
        {"sql": [], "start_time": 1, "end_time": 2},
        {"start_time": 1, "end_time": 2},
    ],
    ids=["empty-sql-list", "no-sql-field"],
)
def test_search_multi_without_queries_is_a_bad_request(client: OpenObserveClient, body):
    resp = client.post("_search_multi", json=body)
    assert resp.status_code == 400, resp.text
    assert resp.json()["message"] == "Failed to parse multi search request"

