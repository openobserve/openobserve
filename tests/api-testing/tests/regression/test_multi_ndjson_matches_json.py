"""/_multi NDJSON decoded straight into Arrow stores what /_json stores for the same records (openobserve#17653)."""

from __future__ import annotations

import time
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, unique_name
from support.wait import wait_until

SEED = {
    "msg": "seed",
    "n": 1,
    "f": 0.5,
    "ok": True,
    "level": "info",
    "k8s": {"pod": "p0", "labels": {"app": "seed"}},
}

# Every field is already in the schema, so the request is eligible for the direct Arrow path.
KNOWN_FIELD_LINES = [
    '{"msg":"plain","n":2,"f":1.25,"ok":false,"level":"warn"}',
    '{"msg":"h\\u00e9llo 世界 \U0001f680","n":3,"level":"info"}',
    '{"msg":"line\\nbreak \\"quoted\\" tab\\t","n":-4,"f":-0.0}',
    '{"msg":"nested","k8s":{"pod":"p1","labels":{"app":"api"}}}',
    '{"msg":"nulls","n":null,"f":null,"level":null}',
    '{"msg":"big","n":9007199254740993,"f":1e300}',
    '   {"msg":"padded","n":5}   ',
    "",
]

# Each of these lines needs the row parser, so the request is replayed through it.
REPLAY_LINES = [
    '{"msg":"first","n":10}',
    # No string into the Boolean "ok": the WAL search then panics concatenating Boolean and Utf8 batches, on /_json too.
    '{"msg":"type mix","n":6.5}',
    '{"msg":"dup-a","msg":"dup-b","n":11}',
    '{"msg":"schema change","brand_new_field":"x","n":12}',
    '{"msg":"array","tags":["a","b"],"n":13}',
    '{"msg":"Mixed Case","Mixed-Key":"v","n":14}',
    '{"msg":"last","n":15}',
]


def _stamp(lines: list[str], base_us: int) -> tuple[list[str], int]:
    """Gives every non-blank line its own _timestamp so both streams sort the same way."""
    out, i = [], 0
    for line in lines:
        if line.strip():
            out.append(line.replace("{", f'{{"_timestamp":{base_us + i},', 1))
            i += 1
        else:
            out.append(line)
    return out, i


def _rows(client: OpenObserveClient, stream: str, base_us: int) -> list[dict[str, Any]]:
    body = search_payload(
        f'SELECT * FROM "{stream}" ORDER BY _timestamp ASC',
        start_time=base_us - 3_600_000_000,
        end_time=base_us + 3_600_000_000,
        size=200,
    )
    resp = client.post("_search", params={"type": "logs", "use_cache": "false"}, json=body)
    return resp.json().get("hits", []) if resp.status_code == 200 else []


def _schema(client: OpenObserveClient, stream: str) -> dict[str, str]:
    return {f["name"]: f["type"] for f in client.streams.schema(stream)["schema"]}


@pytest.fixture
def twin_streams(client: OpenObserveClient) -> Generator[tuple[str, str, int], None, None]:
    """Two streams seeded with the same record, so both have the same known schema."""
    multi, plain = unique_name("pt_ndjson_multi"), unique_name("pt_ndjson_json")
    base_us = (int(time.time()) - 600) * 1_000_000
    for stream in (multi, plain):
        client.streams.ingest_json(stream, [{"_timestamp": base_us - 1, **SEED}])
    for stream in (multi, plain):
        wait_until(lambda s=stream: len(_rows(client, s, base_us)) == 1, timeout=30, msg=f"{stream} seed not stored")
    yield multi, plain, base_us
    for stream in (multi, plain):
        client.streams.delete(stream)


@pytest.mark.parametrize("lines", [KNOWN_FIELD_LINES, REPLAY_LINES], ids=["direct_arrow", "replayed"])
def test_multi_stores_the_same_rows_and_schema_as_json(
    client: OpenObserveClient, twin_streams: tuple[str, str, int], lines: list[str]
):
    """openobserve#17653: a /_multi request decoded straight into Arrow must not diverge from the row parser."""
    multi, plain, base_us = twin_streams
    stamped, count = _stamp(lines, base_us)

    resp = client.post(f"{multi}/_multi", data="\n".join(stamped).encode())
    assert resp.status_code == 200, resp.text
    status = resp.json()["status"][0]
    assert (status["successful"], status["failed"]) == (count, 0), status

    array_body = "[" + ",".join(line for line in stamped if line.strip()) + "]"
    resp = client.post(f"{plain}/_json", data=array_body.encode(), headers={"Content-Type": "application/json"})
    assert resp.status_code == 200, resp.text
    assert resp.json()["status"][0]["successful"] == count, resp.text

    multi_rows = wait_until(
        lambda: (r := _rows(client, multi, base_us)) and len(r) == count + 1 and r,
        timeout=30,
        msg=f"{multi} did not store {count} rows",
    )
    json_rows = wait_until(
        lambda: (r := _rows(client, plain, base_us)) and len(r) == count + 1 and r,
        timeout=30,
        msg=f"{plain} did not store {count} rows",
    )
    assert multi_rows == json_rows, f"/_multi rows differ from /_json rows:\n{multi_rows}\n!=\n{json_rows}"
    assert _schema(client, multi) == _schema(client, plain)


def test_multi_with_a_malformed_line_stores_nothing(client: OpenObserveClient, twin_streams: tuple[str, str, int]):
    """openobserve#17653: a malformed line must still fail the whole request, not keep the lines decoded before it."""
    multi, _, base_us = twin_streams
    body = "\n".join(
        [
            f'{{"_timestamp":{base_us},"msg":"before","n":2}}',
            f'{{"_timestamp":{base_us + 1},"msg":"broken",',
            f'{{"_timestamp":{base_us + 2},"msg":"after","n":3}}',
        ]
    )
    resp = client.post(f"{multi}/_multi", data=body.encode())
    assert resp.status_code == 400, f"a malformed line must refuse the request: {resp.status_code} {resp.text}"
    assert "EOF while parsing" in resp.text, resp.text

    marker = client.post(f"{multi}/_multi", data=f'{{"_timestamp":{base_us + 3},"msg":"marker"}}'.encode())
    assert marker.status_code == 200, marker.text
    rows = wait_until(
        lambda: (r := _rows(client, multi, base_us)) and any(x["msg"] == "marker" for x in r) and r,
        timeout=30,
        msg="marker row not stored",
    )
    assert [r["msg"] for r in rows] == ["seed", "marker"], f"no line of the refused request may be stored: {rows}"
