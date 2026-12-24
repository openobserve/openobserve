"""re_match / re_not_match follow standard regex escapes and accept a column pattern (openobserve#17731)."""

from __future__ import annotations

from collections.abc import Generator

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, time_window, unique_name
from support.wait import wait_until

ROWS = [
    {"msg": "foo bar", "pat": "^foo"},
    {"msg": "bfoob", "pat": "^zzz"},
    {"msg": "food", "pat": "^foo"},
    {"msg": "Afoo", "pat": "oo$"},
]


@pytest.fixture(scope="module")
def regex_stream(client: OpenObserveClient) -> Generator[str, None, None]:
    stream = unique_name("pt_rematch")
    client.streams.ingest_json(stream, ROWS)
    wait_until(
        lambda: len(_msgs(client, f'SELECT msg FROM "{stream}"')) == len(ROWS), timeout=30, msg="rows not stored"
    )
    yield stream
    client.streams.delete(stream)


def _msgs(client: OpenObserveClient, sql: str) -> list[str]:
    start, end = time_window(minutes=30)
    resp = client.post(
        "_search", params={"use_cache": "false"}, json=search_payload(sql, start_time=start, end_time=end)
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert not body.get("function_error"), body.get("function_error")
    return sorted(h["msg"] for h in body["hits"])


@pytest.mark.parametrize(
    ("condition", "expected"),
    [
        (r"re_match(msg, '\bfoo\b')", ["foo bar"]),
        (r"re_not_match(msg, '\bfoo\b')", ["Afoo", "bfoob", "food"]),
        (r"re_match(msg, '\Afoo')", ["foo bar", "food"]),
        (r"re_match(msg, 'foo\z')", ["Afoo"]),
    ],
    ids=["word_boundary", "not_word_boundary", "start_of_text", "end_of_text"],
)
def test_re_match_reads_standard_escapes(client: OpenObserveClient, regex_stream: str, condition: str, expected: list):
    r"""openobserve#17731: the escape cleanup dropped the backslash, so \bfoo\b matched the literal 'bfoob'."""
    assert _msgs(client, f'SELECT msg FROM "{regex_stream}" WHERE {condition}') == expected


def test_re_match_takes_its_pattern_from_a_column(client: OpenObserveClient, regex_stream: str):
    """openobserve#17731: a column pattern was a NotImplemented error before re_match ran on regexp_like."""
    assert _msgs(client, f'SELECT msg FROM "{regex_stream}" WHERE re_match(msg, pat)') == ["Afoo", "foo bar", "food"]
