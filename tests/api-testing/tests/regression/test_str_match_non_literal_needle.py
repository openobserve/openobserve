"""str_match on an indexed field with a NULL or column needle is a plain filter error, not a planner panic (#17377)."""

from __future__ import annotations

from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, time_window, unique_name
from support.wait import wait_until


@pytest.fixture(scope="module")
def indexed_stream(client: OpenObserveClient) -> Generator[str, None, None]:
    stream = unique_name("pt_strmatch")
    client.streams.ingest_json(stream, [{"name": f"n{i}", "other": "n1", "msg": "x"} for i in range(5)])
    resp = client.streams.update_settings(stream, index_fields={"add": ["name", "other"]})
    assert resp.status_code == 200, resp.text
    wait_until(
        lambda: "name" in client.streams.schema(stream).get("settings", {}).get("index_fields", []),
        timeout=15,
        msg="index_fields not applied",
    )
    yield stream
    client.streams.delete(stream)


def _search(client: OpenObserveClient, sql: str) -> dict[str, Any]:
    start, end = time_window(minutes=30)
    resp = client.post(
        "_search", params={"use_cache": "false"}, json=search_payload(sql, start_time=start, end_time=end)
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


@pytest.mark.parametrize(
    "condition",
    ["str_match(name, NULL)", "str_match_ignore_case(name, NULL)", "str_match(name, other)"],
)
def test_non_literal_str_match_needle_reports_the_argument_error(
    client: OpenObserveClient, indexed_stream: str, condition: str
):
    """openobserve#17377: the index optimizer read a non-literal needle and panicked the querier mid-plan."""
    body = _search(client, f'SELECT * FROM "{indexed_stream}" WHERE {condition}')
    errors = " ".join(body.get("function_error") or [])
    assert "Invalid argument types[needle]" in errors, f"expected the str_match argument error, got: {errors}"
    assert "cancelled" not in errors, f"the querier must not have died: {errors}"

    hits = _search(client, f"SELECT * FROM \"{indexed_stream}\" WHERE str_match(name, 'n1')")["hits"]
    assert [h["name"] for h in hits] == ["n1"], hits
