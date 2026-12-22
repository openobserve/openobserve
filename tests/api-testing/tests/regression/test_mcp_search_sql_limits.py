"""MCP SearchSQL answers from _search and caps an unlimited query at the default limit (openobserve#17568)."""

from __future__ import annotations

import json
import os
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, time_window, unique_email, unique_name
from support.wait import wait_until

ROWS = 1100
DEFAULT_LIMIT = int(os.environ.get("ZO_QUERY_DEFAULT_LIMIT", "1000"))


@pytest.fixture(scope="module")
def mcp_client(client: OpenObserveClient) -> Generator[OpenObserveClient, None, None]:
    """With MCP OAuth on (enterprise), /mcp refuses a person's Basic auth but admits a service account."""
    email = unique_email("sa_mcp")
    resp = client.post(
        "service_accounts", json={"email": email, "organization": client.org, "first_name": "", "last_name": ""}
    )
    assert resp.status_code == 200, resp.text
    yield OpenObserveClient(base_url=client.base_url, email=email, password=resp.json()["token"], org=client.org)
    client.delete(f"service_accounts/{email}")


@pytest.fixture(scope="module")
def rows_stream(client: OpenObserveClient) -> Generator[str, None, None]:
    stream = unique_name("pt_mcp_sql")
    client.streams.ingest_json(stream, [{"n": i} for i in range(ROWS)])
    start, end = time_window(minutes=30)

    def stored() -> bool:
        body = search_payload(f'SELECT count(*) AS c FROM "{stream}"', start_time=start, end_time=end)
        resp = client.post("_search", json=body)
        return resp.status_code == 200 and resp.json()["hits"][0]["c"] == ROWS

    wait_until(stored, timeout=30, msg=f"{stream} did not store {ROWS} rows")
    yield stream
    client.streams.delete(stream)


def _search_sql(mcp: OpenObserveClient, sql: str, size: int, **extra: Any) -> dict[str, Any]:
    start, end = time_window(minutes=30)
    request_body = {"query": {"sql": sql, "start_time": start, "end_time": end, "from": 0, "size": size}, **extra}
    rpc = {"name": "SearchSQL", "arguments": {"request_body": request_body}}
    resp = mcp.post("mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": rpc})
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
    result = resp.json()["result"]
    assert result.get("isError") is not True, result
    return json.loads(result["content"][0]["text"])


def _assert_capped_in_partition_mode(body: dict[str, Any]) -> None:
    # Partition mode reports the capped page size and only the capped warning; plain _search adds a partial-data one.
    assert len(body["hits"]) == DEFAULT_LIMIT, len(body["hits"])
    assert body["is_partial"] is True, body.get("function_error")
    assert body["size"] == DEFAULT_LIMIT, f"size {body['size']}: not the partition-mode page of {DEFAULT_LIMIT}"
    errors = body.get("function_error", [])
    assert len(errors) == 1, errors
    assert "capped" in errors[0], errors


def test_search_sql_with_a_limit_returns_exactly_that_many_rows(mcp_client: OpenObserveClient, rows_stream: str):
    """openobserve#17568: the MCP route had moved to the streaming fold; a LIMIT must still come back exact."""
    body = _search_sql(mcp_client, f'SELECT * FROM "{rows_stream}" LIMIT 5', 100)
    assert len(body["hits"]) == 5, body
    assert body["is_partial"] is False, body


@pytest.mark.parametrize("size", [0, -1])
def test_search_sql_without_a_limit_is_capped_in_partition_mode(
    mcp_client: OpenObserveClient, rows_stream: str, size: int
):
    """openobserve#17568: SearchSQL runs _search in partition mode, which cuts a query with no LIMIT to the default."""
    _assert_capped_in_partition_mode(_search_sql(mcp_client, f'SELECT * FROM "{rows_stream}"', size))


def test_search_sql_with_null_agent_options_defaults_to_partition_mode(mcp_client: OpenObserveClient, rows_stream: str):
    """openobserve#17568: a null agent_options is filled with mode partition instead of failing validation."""
    _assert_capped_in_partition_mode(_search_sql(mcp_client, f'SELECT * FROM "{rows_stream}"', 0, agent_options=None))


def test_search_sql_with_a_limit_above_the_default_returns_every_row(mcp_client: OpenObserveClient, rows_stream: str):
    body = _search_sql(mcp_client, f'SELECT * FROM "{rows_stream}" LIMIT 2000', 3000)
    assert len(body["hits"]) == ROWS, len(body["hits"])
    assert body["is_partial"] is False, body.get("function_error")
