"""
Sensitive-data redaction — realtime alerts and realtime pipelines see search-time redaction.

A field protected only at search time is stored raw, so a realtime alert or a realtime
pipeline that reads records during ingestion must rewrite them the way a redacted search
returns them: the alert condition, the notification rows and every pipeline output carry
`[REDACTED]`, and no output carries the raw `_original`.

Notifications are delivered back into this instance's own ingest API (sink streams), as in
`alerts/test_template_time_millis.py`, so the test reads what was actually sent. Root reads
the sinks: they carry no association, so root sees exactly what was stored or delivered.

ENTERPRISE ONLY. A build without it has no `re_patterns` routes, so the suite skips.
"""

import base64
import json
import os
from contextlib import ExitStack
import time
import uuid

import pytest
import requests

from support.wait import wait_until

ORG_ID = os.environ.get("TEST_ORG_ID", "default")
EMAIL_PATTERN = "[a-z]+@corp\\.com"
RAW_EMAIL = "alice@corp.com"
NEGATIVE_WINDOW_SECS = 30


def _suffix():
    return f"{int(time.time())}{uuid.uuid4().hex[:4]}"


@pytest.fixture(scope="module", autouse=True)
def _require_enterprise(create_session, base_url):
    resp = create_session.get(f"{base_url}api/{ORG_ID}/re_patterns")
    if resp.status_code != 200:
        pytest.skip(f"re_patterns unavailable ({resp.status_code}); not an enterprise build")


def _api(base_url, path):
    return f"{base_url}api/{ORG_ID}/{path}"


def _search(session, base_url, sql, allow_missing=False):
    """Hits of `sql`; any HTTP error fails, except a missing stream when `allow_missing`."""
    now = int(time.time() * 1_000_000)
    resp = session.post(
        _api(base_url, "_search?type=logs&use_cache=false"),
        json={
            "query": {
                "sql": sql,
                "start_time": now - 3_600_000_000,
                "end_time": now + 60_000_000,
                "from": 0,
                "size": 100,
            }
        },
    )
    if allow_missing and resp.status_code != 200 and "Search stream not found" in resp.text:
        return []
    assert resp.status_code == 200, f"search {sql}: {resp.status_code} {resp.text}"
    return resp.json().get("hits", [])


def _stays_true(predicate, seconds, interval=5):
    """Fails as soon as `predicate` is false, checking for `seconds`."""
    deadline = time.monotonic() + seconds
    while True:
        assert predicate()
        if time.monotonic() >= deadline:
            return
        time.sleep(interval)


def _association(stream, pattern_id, name):
    return {
        "field": "email",
        "pattern_name": name,
        "description": "sdr realtime outputs",
        "pattern": EMAIL_PATTERN,
        "pattern_id": pattern_id,
        "policy": "Redact",
        "apply_at": "AtSearch",
    }


def _keep_original_and_all_values(session, base_url, stream):
    body = {"store_original_data": True, "index_all_values": True}
    resp = session.put(_api(base_url, f"streams/{stream}/settings?type=logs"), json=body)
    assert resp.status_code == 200, f"settings {stream}: {resp.status_code} {resp.text}"


def _set_association(session, base_url, stream, assoc, action):
    body = {"pattern_associations": {"add": [], "remove": []}}
    body["pattern_associations"][action] = [assoc]
    return session.put(_api(base_url, f"streams/{stream}/settings?type=logs"), json=body)


def _reader_session(session, base_url, cleanup):
    """A non-root admin: root reads protected streams raw, so only this user shows redaction."""
    email = f"sdr_rt_reader_{_suffix()}@example.com"
    password = "SdrReaderPass#12345"
    resp = session.post(
        _api(base_url, "users"),
        json={"email": email, "password": password, "first_name": "sdr", "last_name": "reader", "role": "admin"},
    )
    cleanup(lambda: session.delete(_api(base_url, f"users/{email}")))
    assert resp.status_code in (200, 201), f"reader: {resp.status_code} {resp.text}"
    reader = requests.Session()
    token = base64.b64encode(f"{email}:{password}".encode()).decode()
    reader.headers.update({"Authorization": f"Basic {token}"})
    return reader


def _wait_until_redacted(reader, base_url, stream):
    """Waits until the association is effective: the seeded email reads back redacted."""

    def redacted():
        hits = _search(reader, base_url, f"SELECT email FROM \"{stream}\" WHERE level = 'seed'")
        return hits and all(hit.get("email") == "[REDACTED]" for hit in hits)

    wait_until(redacted, timeout=60, interval=2, msg=f"association effective on {stream}")


def _alert_payload(name, stream, condition, destination):
    return {
        "name": name,
        "stream_type": "logs",
        "stream_name": stream,
        "is_real_time": True,
        "query_condition": {"type": "custom", "conditions": [dict(condition, type=None, id="c1")]},
        "trigger_condition": {
            "period": 10,
            "operator": ">=",
            "threshold": 1,
            "silence": 10,
            "frequency": 1,
            "frequency_type": "minutes",
        },
        "destinations": [destination],
        "enabled": True,
        # Without a row template `{rows}` renders as an empty string.
        "row_template": "email={email} level={level}",
        "row_template_type": "String",
    }


def _stream_node(node_id, stream, io_type):
    return {
        "id": node_id,
        "type": io_type,
        "data": {"node_type": "stream", "stream_name": stream, "stream_type": "logs", "org_id": ORG_ID},
        "position": {"x": 100, "y": 100},
        "io_type": io_type,
    }


def _pipeline_payload(name, source, copy, function):
    src, fn, out, back = (str(uuid.uuid4()) for _ in range(4))
    return {
        "name": name,
        "description": "",
        "source": {"source_type": "realtime"},
        "nodes": [
            _stream_node(src, source, "input"),
            {
                "id": fn,
                "type": "default",
                "data": {"node_type": "function", "name": function, "after_flatten": False},
                "position": {"x": 300, "y": 100},
                "io_type": "default",
            },
            _stream_node(out, copy, "output"),
            _stream_node(back, source, "output"),
        ],
        "edges": [
            {"id": f"e-{src}-{fn}", "source": src, "target": fn},
            {"id": f"e-{fn}-{out}", "source": fn, "target": out},
            {"id": f"e-{fn}-{back}", "source": fn, "target": back},
        ],
        "org": ORG_ID,
    }


@pytest.fixture(scope="module")
def protected(create_session, base_url):
    """Two `AtSearch`-protected streams: one with realtime alerts, one with a realtime pipeline."""
    with ExitStack() as stack:
        yield _build(create_session, base_url, stack.callback)


def _build(session, base_url, cleanup):
    """Creates every resource; `cleanup` runs LIFO, so each registers its teardown once it exists."""
    s = _suffix()
    names = {
        "alert_src": f"sdr_rt_src_{s}",
        "pipeline_src": f"sdr_rt_plsrc_{s}",
        "sink": f"sdr_rt_sink_{s}",
        "probe_sink": f"sdr_rt_probe_{s}",
        "copy": f"sdr_rt_copy_{s}",
    }
    pattern_name = f"sdr_rt_email_{s}"
    template = f"sdr_rt_rows_{s}"
    function = f"sdr_rt_leak_{s}"

    def drop_streams():
        for stream in names.values():
            session.delete(_api(base_url, f"streams/{stream}?type=logs"))

    cleanup(drop_streams)
    # The probe sink is seeded so its negative check reads an existing stream.
    for stream in (names["alert_src"], names["pipeline_src"], names["copy"], names["probe_sink"]):
        resp = session.post(_api(base_url, f"{stream}/_json"), json=[{"level": "seed", "email": "seed@corp.com"}])
        assert resp.status_code == 200, f"seed {stream}: {resp.status_code} {resp.text}"
    # The copy is not reseeded: only the pipeline's outputs may give it an `_o2_id` column.
    _keep_original_and_all_values(session, base_url, names["copy"])
    for stream in (names["alert_src"], names["pipeline_src"]):
        _keep_original_and_all_values(session, base_url, stream)
        # A stream that keeps `_original` but has no `_o2_id` column yet refuses a WHERE query.
        resp = session.post(_api(base_url, f"{stream}/_json"), json=[{"level": "seed", "email": "seed@corp.com"}])
        assert resp.status_code == 200, f"reseed {stream}: {resp.status_code} {resp.text}"

    resp = session.post(
        _api(base_url, "re_patterns"),
        json={"name": pattern_name, "description": "sdr realtime outputs", "pattern": EMAIL_PATTERN},
    )
    assert resp.status_code == 200, f"pattern: {resp.status_code} {resp.text}"
    body = session.get(_api(base_url, "re_patterns")).json()
    patterns = body["patterns"] if isinstance(body, dict) else body
    pattern_id = next(p["id"] for p in patterns if p["name"] == pattern_name)
    cleanup(lambda: session.delete(_api(base_url, f"re_patterns/{pattern_id}")))

    for stream in (names["alert_src"], names["pipeline_src"]):
        assoc = _association(stream, pattern_id, pattern_name)
        resp = _set_association(session, base_url, stream, assoc, "add")
        cleanup(lambda stream=stream, assoc=assoc: _set_association(session, base_url, stream, assoc, "remove"))
        assert resp.status_code == 200, f"associate {stream}: {resp.status_code} {resp.text}"
    # An alert or pipeline that runs before the association does would see the raw value.
    reader = _reader_session(session, base_url, cleanup)
    for stream in (names["alert_src"], names["pipeline_src"]):
        _wait_until_redacted(reader, base_url, stream)

    resp = session.post(
        _api(base_url, "alerts/templates"),
        json={"name": template, "type": "http", "title": "", "body": '{"rows": "{rows}"}'},
    )
    cleanup(lambda: session.delete(_api(base_url, f"alerts/templates/{template}")))
    assert resp.status_code == 200, f"template: {resp.status_code} {resp.text}"

    for sink, condition in (
        (names["sink"], {"column": "level", "operator": "=", "value": "error"}),
        (names["probe_sink"], {"column": "email", "operator": "contains", "value": "alice"}),
    ):
        destination = f"{sink}_dest"
        resp = session.post(
            _api(base_url, "alerts/destinations"),
            json={
                "name": destination,
                "type": "http",
                "method": "post",
                "url": _api(base_url, f"{sink}/_json"),
                "template": template,
                "headers": {"Authorization": session.headers["Authorization"]},
            },
        )
        cleanup(lambda destination=destination: session.delete(_api(base_url, f"alerts/destinations/{destination}")))
        assert resp.status_code == 200, f"destination: {resp.status_code} {resp.text}"
        resp = session.post(
            f"{base_url}api/v2/{ORG_ID}/alerts?type=logs",
            json=_alert_payload(f"{sink}_alert", names["alert_src"], condition, destination),
        )
        assert resp.status_code == 200, f"alert: {resp.status_code} {resp.text}"
        alert_id = resp.json().get("id")
        cleanup(lambda alert_id=alert_id: session.delete(f"{base_url}api/v2/{ORG_ID}/alerts/{alert_id}?folder=default"))

    resp = session.post(
        _api(base_url, "functions"),
        json={"name": function, "function": ".leak = .email\n.", "params": "row", "transType": 0},
    )
    assert resp.status_code == 200, f"function: {resp.status_code} {resp.text}"
    cleanup(lambda: session.delete(_api(base_url, f"functions/{function}")))

    pipeline_name = f"sdr_rt_pl_{s}"
    resp = session.post(
        _api(base_url, "pipelines"),
        json=_pipeline_payload(pipeline_name, names["pipeline_src"], names["copy"], function),
    )
    assert resp.status_code == 200, f"pipeline: {resp.status_code} {resp.text}"
    listed = session.get(_api(base_url, "pipelines")).json().get("list", [])
    pipeline_id = next(p["pipeline_id"] for p in listed if p["name"] == pipeline_name.lower())
    cleanup(lambda: session.delete(_api(base_url, f"pipelines/{pipeline_id}")))

    _deliver(session, base_url, names)
    return names


def _deliver(session, base_url, names):
    """Ingests the protected record until the alert sink and the pipeline copy both have it.

    A record ingested before the alert or pipeline reached the ingest path cannot reach
    them, so the record is sent again until both outputs show up.
    """
    record = [{"level": "error", "email": RAW_EMAIL, "msg": "x"}]

    def delivered():
        for stream in (names["alert_src"], names["pipeline_src"]):
            resp = session.post(_api(base_url, f"{stream}/_json"), json=record)
            assert resp.status_code == 200, f"ingest {stream}: {resp.status_code} {resp.text}"
        sink = _search(session, base_url, f'SELECT * FROM "{names["sink"]}"', allow_missing=True)
        copy = _search(session, base_url, f"SELECT * FROM \"{names['copy']}\" WHERE level = 'error'")
        return sink and copy

    wait_until(delivered, timeout=120, interval=5, msg="alert notification and pipeline copy")


def test_alert_notification_carries_redacted_rows(create_session, base_url, protected):
    hits = _search(create_session, base_url, f'SELECT * FROM "{protected["sink"]}"')
    text = json.dumps(hits)
    assert "[REDACTED]" in text, hits
    assert RAW_EMAIL not in text, hits
    assert "_original" not in text, hits
    assert "_all_values" not in text, hits


def test_alert_condition_sees_redacted_values(create_session, base_url, protected):
    # The probe matches `alice` only on the raw value, so it must never fire.
    sql = f'SELECT * FROM "{protected["probe_sink"]}"'
    seeded = wait_until(lambda: _search(create_session, base_url, sql), timeout=60, interval=5, msg="probe seed")
    assert [hit.get("level") for hit in seeded] == ["seed"], seeded

    def only_the_seed():
        hits = _search(create_session, base_url, sql)
        assert [hit.get("level") for hit in hits] == ["seed"], hits
        return True

    _stays_true(only_the_seed, NEGATIVE_WINDOW_SECS)


def test_pipeline_outputs_are_redacted(create_session, base_url, protected):
    hits = _search(create_session, base_url, f"SELECT * FROM \"{protected['copy']}\" WHERE level = 'error'")
    assert hits, "the pipeline copy is empty"
    for hit in hits:
        assert hit.get("email") == "[REDACTED]", hit
        assert hit.get("leak") == "[REDACTED]", hit
        assert hit.get("_original") is None, hit
        # The copy keeps originals, so a filtered search of it needs every output to carry an id.
        assert hit.get("_o2_id"), hit
    assert RAW_EMAIL not in json.dumps(hits)


def test_source_stores_raw_and_pipeline_write_back_is_redacted(create_session, base_url, protected):
    # Root reads raw, so the alert source proves the field is protected at search time only.
    alert_src = _search(create_session, base_url, f'SELECT email FROM "{protected["alert_src"]}"')
    assert RAW_EMAIL in {hit.get("email") for hit in alert_src}, alert_src
    # Positive control: the source keeps `_original`, so its absence from the outputs means something.
    originals = _search(
        create_session,
        base_url,
        f"SELECT _original FROM \"{protected['alert_src']}\" WHERE level = 'error'",
    )
    assert any(hit.get("_original") for hit in originals), originals
    # A pipeline that owns its source writes back what it read, which is redacted.
    pipeline_src = _search(
        create_session,
        base_url,
        f"SELECT email FROM \"{protected['pipeline_src']}\" WHERE level = 'error'",
    )
    # A record sent before the pipeline reached the ingest path is stored raw, so only presence counts.
    assert "[REDACTED]" in {hit.get("email") for hit in pipeline_src}, pipeline_src
