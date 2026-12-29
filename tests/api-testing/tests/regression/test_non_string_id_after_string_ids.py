"""A record whose `_id` is not a string is stored even where the columnar fast path cannot take it (#16608)."""

from __future__ import annotations

from support import otlp_json
from support.client import OpenObserveClient
from support.factories import unique_name
from support.wait import wait_until


def _stored_markers(client: OpenObserveClient, stream: str, want: set[str]) -> set[str] | None:
    resp = client.search.sql(f'SELECT m FROM "{stream}"', minutes=30, size=100, raise_for_status=False)
    if resp.status_code != 200:
        return None
    stored = {h.get("m") for h in resp.json().get("hits", [])}
    return stored if want <= stored else None


def test_json_batch_with_a_numeric_id_is_stored_on_a_stream_that_has_string_ids(
    client: OpenObserveClient, temp_stream_name: str
):
    """openobserve#16608: the numeric `_id` panicked the writer, so the whole batch, good rows included, was lost."""
    seed = client.post(f"{temp_stream_name}/_json", json=[{"_id": "a1", "m": "seed"}])
    assert seed.status_code == 200, seed.text

    batch = [{"m": "good-1"}, {"_id": 7, "m": "numeric-id"}, {"m": "good-2"}]
    resp = client.post(f"{temp_stream_name}/_json", json=batch)
    assert resp.status_code == 200, resp.text
    status = resp.json()["status"][0]
    assert (status["successful"], status["failed"]) == (3, 0), status

    wait_until(
        lambda: _stored_markers(client, temp_stream_name, {"seed", "good-1", "numeric-id", "good-2"}),
        timeout=30,
        msg=f"not every record reached {temp_stream_name}",
    )


def test_otlp_log_with_an_integer_id_attribute_is_stored(client: OpenObserveClient):
    """openobserve#16608: OTLP logs always take the slow path, so an integer `_id` attribute failed on every retry."""
    stream = unique_name("pyt_16608_otlp")
    marker = unique_name("pyt16608")
    id_attr = {"key": "_id", "value": {"intValue": "7"}}
    records = [
        otlp_json.log_record(f"{marker}-plain"),
        otlp_json.log_record(f"{marker}-int-id", attributes=[id_attr]),
    ]
    try:
        resp = client.otlp.logs_json(otlp_json.logs_request(records), stream=stream)
        assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"

        def stored():
            r = client.search.sql(f'SELECT body FROM "{stream}"', minutes=30, raise_for_status=False)
            bodies = {h.get("body") for h in r.json().get("hits", [])} if r.status_code == 200 else set()
            return bodies if {f"{marker}-plain", f"{marker}-int-id"} <= bodies else None

        wait_until(stored, timeout=30, msg=f"OTLP records not stored in {stream}")
    finally:
        client.streams.delete(stream)
