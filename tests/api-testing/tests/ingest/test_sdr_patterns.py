"""
Sensitive-data redaction — pattern admission guards and the redaction round trip
(SDR-01 .. SDR-08).

Feature: fail-closed redaction and the logs work merged as 6971683fe6 (#15086) with
o2-enterprise#2789.

The guards below are what make `ZO_SDR_FAIL_CLOSED`'s "unbuilt pattern" state
unreachable from the API: a pattern that vectorscan cannot build is rejected on create
AND on update, a pattern cannot be orphaned by deleting it out from under a stream, and
the Detect policy cannot be authored unless the node opts in. If any of them regresses,
an association can reach a state where the fail-closed path refuses ingestion for a
whole org, so they are worth pinning even though each is only a 400.

ENTERPRISE ONLY. A build without it has no `re_patterns` routes, so the suite skips
rather than report a false green.

All artifacts are namespaced `sdr_auto_*` and torn down by fixtures.
"""

import base64
import os
import time
import uuid

import pytest
import requests

ORG_ID = os.environ.get("TEST_ORG_ID", "default")
CARD = "4111111111111111"
# Unbuildable: an unbalanced group. PatternManager::test_pattern rejects it, which is the
# behaviour these tests exist to pin.
UNBUILDABLE = "("


def _suffix():
    return f"{int(time.time())}{uuid.uuid4().hex[:4]}"


@pytest.fixture(scope="module", autouse=True)
def _require_enterprise(create_session, base_url):
    """Skip unless this build can actually compile patterns."""
    resp = create_session.get(f"{base_url}api/{ORG_ID}/re_patterns")
    if resp.status_code != 200:
        pytest.skip(f"re_patterns unavailable ({resp.status_code}); not an enterprise build")


def _create_pattern(session, base_url, name, pattern):
    return session.post(
        f"{base_url}api/{ORG_ID}/re_patterns",
        json={"name": name, "description": "sdr auto test", "pattern": pattern},
    )


def _list_patterns(session, base_url):
    body = session.get(f"{base_url}api/{ORG_ID}/re_patterns").json()
    return body["patterns"] if isinstance(body, dict) else body


def _pattern_id(session, base_url, name):
    for p in _list_patterns(session, base_url):
        if p["name"] == name:
            return p["id"]
    return None


def _associate(
    session, base_url, stream, field, pattern_id, pattern, name,
    policy="Redact", stream_type="logs", org=ORG_ID,
):
    return session.put(
        f"{base_url}api/{org}/streams/{stream}/settings?type={stream_type}",
        json={
            "pattern_associations": {
                "add": [
                    {
                        "field": field,
                        "pattern_name": name,
                        "description": "sdr auto test",
                        "pattern": pattern,
                        "pattern_id": pattern_id,
                        "policy": policy,
                        "apply_at": "Both",
                    }
                ],
                "remove": [],
            }
        },
    )


def _search(session, base_url, sql, minutes=60):
    now = int(time.time() * 1_000_000)
    return session.post(
        f"{base_url}api/{ORG_ID}/_search?type=logs",
        json={
            "query": {
                "sql": sql,
                "start_time": now - minutes * 60 * 1_000_000,
                "end_time": now,
                "from": 0,
                "size": 50,
            }
        },
    )


def _poll_search(session, base_url, sql, predicate, timeout=45, what="condition", required=True):
    """Searches until `predicate(hits)` holds; returns the last hits either way when not required.

    The association has to reach the pattern manager, and a fresh row has to reach search,
    before either is observable. A fixed sleep either wastes time or — under CI load —
    expires early and fails as "nothing was redacted", which reads like a redaction defect
    rather than a timing one.

    `required=False` is for the fixture: it waits for propagation without owning the
    verdict, so a real redaction regression still fails SDR-01 by name instead of erroring
    every test that shares the fixture.
    """
    deadline = time.time() + timeout
    hits = []
    while time.time() < deadline:
        resp = _search(session, base_url, sql)
        if resp.status_code == 200:
            hits = resp.json().get("hits", [])
            if predicate(hits):
                return hits
        time.sleep(1)
    if required:
        raise AssertionError(f"{what} did not happen within {timeout}s; last hits: {hits}")
    return hits


@pytest.fixture(scope="module")
def reader_email():
    return f"sdr_auto_reader_{_suffix()}@example.com"


@pytest.fixture(scope="module")
def reader_session(create_session, base_url, reader_email):
    """A non-root admin without the `logs_unredacted` grant: it must see redacted values.

    Root reads protected streams raw (search-time redaction phase 2), so every assertion
    that a raw value never comes back runs as this user.
    """
    email = reader_email
    password = "SdrReaderPass#12345"
    resp = create_session.post(
        f"{base_url}api/{ORG_ID}/users",
        json={
            "email": email,
            "password": password,
            "first_name": "sdr",
            "last_name": "reader",
            "role": "admin",
        },
    )
    try:
        assert resp.status_code in (200, 201), f"reader create failed: {resp.status_code} {resp.text}"
        session = requests.Session()
        token = base64.b64encode(f"{email}:{password}".encode()).decode()
        session.headers.update({"Authorization": f"Basic {token}"})
        yield session
    finally:
        create_session.delete(f"{base_url}api/{ORG_ID}/users/{email}")


@pytest.fixture(scope="module")
def redacted_stream(request, create_session, reader_session, base_url):
    """A stream with one card-number pattern associated to `body` at Both.

    Every resource registers its own teardown the moment it exists. Asserting before a
    single `yield` would skip teardown entirely on a half-built fixture, orphaning an
    org-level pattern that nothing else sweeps: `cleanupRegexPatterns` matches only the
    names in the shared test-data files, and no suite calls it for `sdr_auto_*`.
    """
    suffix = _suffix()
    stream = f"sdr_auto_{suffix}"
    name = f"sdr_auto_card_{suffix}"

    def _drop_stream():
        create_session.delete(f"{base_url}api/{ORG_ID}/streams/{stream}?type=logs")

    def _assoc(field, policy):
        return {
            "field": field,
            "pattern_name": name,
            "description": "sdr auto test",
            "pattern": "[0-9]{16}",
            "pattern_id": pattern_id,
            "policy": policy,
            "apply_at": "Both",
        }

    def _drop_associations():
        # Remove EVERY association a test in this module may have added, not just the one
        # the fixture created: test_sdr_06 attempts a Detect association on `service` and
        # skips where the node allows it, which would otherwise leave that association in
        # place, block the pattern delete, and orphan an org-level pattern silently.
        create_session.put(
            f"{base_url}api/{ORG_ID}/streams/{stream}/settings?type=logs",
            json={
                "pattern_associations": {
                    "add": [],
                    "remove": [_assoc("body", "Redact"), _assoc("service", "Detect")],
                }
            },
        )

    def _drop_pattern():
        # Resolve the id again rather than closing over it: the pattern exists from the
        # moment create answers 200, which is before the list lookup that names it.
        found = _pattern_id(create_session, base_url, name)
        assert found, f"pattern {name} was created but cannot be found to delete"
        deleted = create_session.delete(f"{base_url}api/{ORG_ID}/re_patterns/{found}")
        # Assert rather than hope: a blocked delete means an association survived teardown,
        # and the next run inherits a pattern it did not create.
        assert deleted.status_code == 200, (
            f"pattern {name} was not deleted ({deleted.status_code} {deleted.text}); "
            "an association probably survived teardown"
        )

    # Finalizers run LIFO, so registering in creation order tears down in the only order
    # the server accepts: associations, then the pattern they block, then the stream.
    resp = create_session.post(
        f"{base_url}api/{ORG_ID}/{stream}/_json",
        json=[{"body": f"charged card {CARD} ok", "service": "billing"}],
    )
    request.addfinalizer(_drop_stream)
    assert resp.status_code == 200, f"ingest failed: {resp.status_code} {resp.text}"

    created = _create_pattern(create_session, base_url, name, "[0-9]{16}")
    if created.status_code == 200:
        request.addfinalizer(_drop_pattern)
    assert created.status_code == 200, f"pattern create failed: {created.status_code} {created.text}"
    pattern_id = _pattern_id(create_session, base_url, name)
    assert pattern_id, "pattern was created but does not appear in the list"

    associated = _associate(create_session, base_url, stream, "body", pattern_id, "[0-9]{16}", name)
    request.addfinalizer(_drop_associations)
    assert associated.status_code == 200, (
        f"association failed: {associated.status_code} {associated.text}"
    )

    # The association has to reach the pattern manager before a search reflects it.
    # Not required: SDR-01 is the test that judges whether redaction happened.
    _poll_search(
        reader_session,
        base_url,
        f'SELECT body FROM "{stream}"',
        lambda hits: any("[REDACTED]" in h.get("body", "") for h in hits),
        required=False,
    )

    yield {"stream": stream, "name": name, "id": pattern_id}


# ---------------------------------------------------------------------------
# SDR-01/02 — the redaction round trip
# ---------------------------------------------------------------------------


def test_sdr_01_search_returns_redacted_values(reader_session, base_url, redacted_stream):
    """A card number ingested into an associated field must never come back in a search."""
    hits = _poll_search(
        reader_session,
        base_url,
        f'SELECT body FROM "{redacted_stream["stream"]}"',
        lambda h: any("[REDACTED]" in r.get("body", "") for r in h),
        what="the card number was redacted",
    )

    bodies = [h.get("body", "") for h in hits]
    assert bodies, "no hits came back; the fixture row should be searchable"
    assert all(CARD not in b for b in bodies), f"unredacted card number in {bodies}"


def test_sdr_02_redaction_applies_to_rows_ingested_after_association(
    create_session, reader_session, base_url, redacted_stream
):
    """apply_at=Both covers later writes too, not just the rows present at association."""
    resp = create_session.post(
        f"{base_url}api/{ORG_ID}/{redacted_stream['stream']}/_json",
        json=[{"body": f"second charge {CARD} ok", "service": "billing"}],
    )
    assert resp.status_code == 200

    hits = _poll_search(
        reader_session,
        base_url,
        f'SELECT body FROM "{redacted_stream["stream"]}"',
        lambda h: any("second charge" in r.get("body", "") for r in h),
        what="the row ingested after association became searchable",
    )
    later = [h.get("body", "") for h in hits if "second charge" in h.get("body", "")]
    assert all(CARD not in b for b in later), f"unredacted card number in {later}"


# ---------------------------------------------------------------------------
# SDR-12..14 — o2-enterprise#3610: redaction runs at the scan, so no query shape bypasses it
# ---------------------------------------------------------------------------

# Every shape #3610 found returning the raw value while redaction ran on the response.
BYPASS_QUERIES = [
    "SELECT lower(body) AS v FROM {s}",
    "SELECT upper(body) AS v FROM {s}",
    "SELECT reverse(body) AS v FROM {s}",
    "SELECT replace(body, 'charged card ', '') AS v FROM {s}",
    "SELECT regexp_replace(body, '^charged card ', '') AS v FROM {s}",
    "SELECT substr(body, 14, 16) AS v FROM {s}",
    "SELECT concat(substr(body, 1, 20), substr(body, 21)) AS v FROM {s}",
    "SELECT CAST(body AS VARCHAR) AS v FROM {s}",
    "SELECT array_agg(body) AS v FROM {s}",
    "SELECT body AS v, count(*) AS c FROM {s} GROUP BY body",
    "SELECT DISTINCT body AS v FROM {s}",
    "SELECT v FROM (SELECT lower(body) AS v FROM {s}) sub",
    "WITH c AS (SELECT body FROM {s}) SELECT reverse(body) AS v FROM c",
]


def _leaks(payload):
    text = str(payload)
    return CARD in text or CARD[::-1] in text


@pytest.mark.parametrize("sql", BYPASS_QUERIES)
def test_sdr_12_no_query_shape_returns_the_raw_value(reader_session, base_url, redacted_stream, sql):
    resp = _search(reader_session, base_url, sql.format(s=f'"{redacted_stream["stream"]}"'))
    assert resp.status_code == 200, f"{sql}: {resp.status_code} {resp.text}"
    hits = resp.json().get("hits", [])
    assert hits, f"{sql} returned no rows; the fixture row should be searchable"
    assert not _leaks(hits), f"{sql} leaked the raw value: {hits}"


def test_sdr_13_filters_and_encodings_see_only_redacted_values(
    reader_session, base_url, redacted_stream
):
    stream = f'"{redacted_stream["stream"]}"'
    resp = _search(reader_session, base_url, f"SELECT encode(body, 'base64') AS v FROM {stream}")
    assert resp.status_code == 200, resp.text
    # DataFusion's base64 omits the padding
    decoded = [base64.b64decode(h["v"] + "=" * (-len(h["v"]) % 4)).decode() for h in resp.json()["hits"]]
    assert decoded, "no rows came back"
    assert not _leaks(decoded), f"base64 carried the raw value: {decoded}"

    # A predicate that is true for the redacted value must not select rows by the raw one.
    oracle = _search(
        reader_session,
        base_url,
        f"SELECT count(*) AS c FROM {stream} WHERE body LIKE '%{CARD[:6]}%'",
    )
    assert oracle.status_code == 200, oracle.text
    assert oracle.json()["hits"][0]["c"] == 0, f"a filter matched the raw value: {oracle.text}"


def test_sdr_14_query_function_and_streaming_see_only_redacted_values(
    reader_session, base_url, redacted_stream
):
    now = int(time.time() * 1_000_000)
    query = {
        "sql": f'SELECT * FROM "{redacted_stream["stream"]}"',
        "start_time": now - 60 * 60 * 1_000_000,
        "end_time": now,
        "from": 0,
        "size": 50,
        # A query function copying the field ran before the old response-level redaction.
        "query_fn": base64.b64encode(b".leak = .body\n.").decode(),
    }
    resp = reader_session.post(f"{base_url}api/{ORG_ID}/_search?type=logs", json={"query": query})
    assert resp.status_code == 200, resp.text
    hits = resp.json().get("hits", [])
    assert any("[REDACTED]" in h.get("leak", "") for h in hits), f"no copied field: {hits}"
    assert not _leaks(hits), f"the query function copy leaked the raw value: {hits}"

    stream = reader_session.post(
        f"{base_url}api/{ORG_ID}/_search_stream?type=logs", json={"query": query}
    )
    assert stream.status_code == 200, stream.text
    assert "[REDACTED]" in stream.text, f"streaming returned no redacted row: {stream.text[:300]}"
    assert not _leaks(stream.text), "the streaming search leaked the raw value"


def test_sdr_15_root_reads_the_raw_value(create_session, base_url, redacted_stream):
    """Phase 2: root reads a protected stream raw; the fixture row predates ingest redaction."""
    hits = _poll_search(
        create_session,
        base_url,
        f'SELECT body FROM "{redacted_stream["stream"]}" WHERE body LIKE \'%{CARD[:6]}%\'',
        lambda h: any(CARD in r.get("body", "") for r in h),
        what="root read the raw card number",
    )
    assert hits, "root found no row by its raw value"


# ---------------------------------------------------------------------------
# SDR-03..06 — the admission guards that keep an association buildable
# ---------------------------------------------------------------------------


def test_sdr_03_create_rejects_an_unbuildable_pattern(create_session, base_url):
    """A pattern vectorscan cannot compile must never reach the database."""
    resp = _create_pattern(create_session, base_url, f"sdr_auto_bad_{_suffix()}", UNBUILDABLE)
    assert resp.status_code == 400, f"expected 400, got {resp.status_code} {resp.text}"


def test_sdr_04_update_rejects_an_unbuildable_pattern(create_session, base_url, redacted_stream):
    """The same guard on update — otherwise a built association becomes unbuildable in place."""
    resp = create_session.put(
        f"{base_url}api/{ORG_ID}/re_patterns/{redacted_stream['id']}",
        json={
            "name": redacted_stream["name"],
            "description": "sdr auto test",
            "pattern": UNBUILDABLE,
        },
    )
    assert resp.status_code == 400, f"expected 400, got {resp.status_code} {resp.text}"

    # And the stored pattern is untouched, so redaction still works.
    stored = [p for p in _list_patterns(create_session, base_url) if p["id"] == redacted_stream["id"]]
    assert stored and stored[0]["pattern"] == "[0-9]{16}"


def test_sdr_05_delete_is_blocked_while_a_stream_uses_the_pattern(
    create_session, base_url, redacted_stream
):
    """Deleting an associated pattern would leave an association that cannot be built."""
    resp = create_session.delete(f"{base_url}api/{ORG_ID}/re_patterns/{redacted_stream['id']}")
    assert resp.status_code == 400, f"expected 400, got {resp.status_code} {resp.text}"
    assert "associated" in resp.text.lower(), f"unexpected rejection reason: {resp.text}"


def test_sdr_06_detect_policy_needs_the_node_to_opt_in(create_session, base_url, redacted_stream):
    """Detect is count-only and gated on ZO_SDR_DETECT_POLICY_ENABLED.

    Skipped where the node has opted in, since there the association is legitimate.
    """
    resp = _associate(
        create_session,
        base_url,
        redacted_stream["stream"],
        "service",
        redacted_stream["id"],
        "[0-9]{16}",
        redacted_stream["name"],
        policy="Detect",
    )
    if resp.status_code == 200:
        pytest.skip("ZO_SDR_DETECT_POLICY_ENABLED is on for this node")
    assert resp.status_code == 400, f"expected 400, got {resp.status_code} {resp.text}"
    assert "detect" in resp.text.lower(), f"unexpected rejection reason: {resp.text}"


@pytest.mark.parametrize("stream_type", ["metrics", "profiles"])
def test_sdr_16_only_logs_and_traces_accept_patterns(
    request, create_session, base_url, redacted_stream, stream_type
):
    """Redaction is available on logs and traces streams only."""
    name = f"sdr_auto_unsupported_{_suffix()}"
    stream_url = f"{base_url}api/{ORG_ID}/streams/{name}?type={stream_type}"
    resp = create_session.post(
        stream_url, json={"fields": [{"name": "card", "type": "Utf8"}], "settings": {}}
    )
    request.addfinalizer(lambda: create_session.delete(stream_url))
    assert resp.status_code == 200, f"create failed: {resp.status_code} {resp.text}"

    resp = _associate(
        create_session,
        base_url,
        name,
        "card",
        redacted_stream["id"],
        "[0-9]{16}",
        redacted_stream["name"],
        stream_type=stream_type,
    )
    assert resp.status_code == 400, f"expected 400, got {resp.status_code} {resp.text}"
    assert "logs and traces streams" in resp.text, f"unexpected rejection reason: {resp.text}"


# ---------------------------------------------------------------------------
# SDR-07/08 — config surface
# ---------------------------------------------------------------------------


def test_sdr_07_config_always_reports_ai_enabled_as_a_bool(create_session, base_url):
    """`/config` keeps reporting `ai_enabled`, and reports it as a boolean.

    #15086 turned O2_AI_ENABLED on by default and gated the reported value on an agent
    target being configured. This does NOT exercise that gate — the target is server
    env (O2_AGENT_URL / O2_AI_HA_ENABLED) and cannot be toggled from a test against a
    running instance. What it pins is the contract the frontend depends on: the key is
    present and boolean. If it disappeared, the UI would read undefined and quietly
    render AI controls that can only fail.
    """
    resp = create_session.get(f"{base_url}api/{ORG_ID}/config")
    assert resp.status_code == 200, f"config failed: {resp.status_code} {resp.text}"

    body = resp.json()
    assert "ai_enabled" in body, "config no longer reports ai_enabled"
    assert isinstance(body["ai_enabled"], bool), f"ai_enabled is not a bool: {body['ai_enabled']!r}"


def test_sdr_08_search_around_is_single_stream(create_session, base_url, redacted_stream):
    """The _around endpoint is per-stream; the UI picks the stream from the hit.

    Pins the contract the multi-stream search-around work depends on: a request naming
    one stream returns that stream's neighbours rather than erroring or fanning out.
    """
    hits = _search(
        create_session, base_url, f'SELECT * FROM "{redacted_stream["stream"]}"'
    ).json().get("hits", [])
    assert hits, "fixture row is not searchable"
    key = hits[0]["_timestamp"]

    encoded = base64.b64encode(
        f'SELECT * FROM "{redacted_stream["stream"]}" '.encode()
    ).decode()
    resp = create_session.post(
        f"{base_url}api/{ORG_ID}/{redacted_stream['stream']}/_around"
        f"?key={key}&size=10&sql={encoded}&type=logs"
    )
    assert resp.status_code == 200, f"search around failed: {resp.status_code} {resp.text}"

    around = resp.json().get("hits")
    # An empty list satisfies "hits is present", so it cannot stand in for "returned this
    # stream's neighbours": the key row has to be among them, and nothing may come back
    # from anywhere else.
    assert around, f"search around returned no rows: {resp.text[:200]}"
    assert any(h.get("_timestamp") == key for h in around), (
        f"the key row {key} is not among the {len(around)} rows returned"
    )
    foreign = {h["_stream_name"] for h in around if h.get("_stream_name")} - {
        redacted_stream["stream"]
    }
    assert not foreign, f"rows from other streams came back: {sorted(foreign)}"


# This route had no test of any kind. #15361 fixed a cross-org hole in it: it
# took ids straight from the body and called `db::re_pattern::remove(&id)` with
# no org anywhere in the path, so any org could delete any other org's patterns
# by id — and the fix shipped with nothing pinning it. SDR-10 is that
# regression.
#
# Its contract differs from the pipelines and functions bulk routes, which
# record per id and delete what they can: this one validates every id first and
# returns early if ANY of them fails, so one bad id in a batch deletes nothing.
# SDR-11 pins that, because "partial success" is the behaviour a caller would
# otherwise assume from the shared `{successful, unsuccessful, err}` envelope.


@pytest.fixture(scope="module")
def other_org(create_session, base_url):
    """Identifier of a second org, for the cross-org case.

    Teardown is best-effort: `DELETE /api/organizations/{id}` answers 404 even
    for a just-created org on this build (#15241, and
    `tests/orgs/test_organisations.py::test_delete_organization_observed_broken`
    pins it as an xfail), so this leaves one org behind for now. Trying the
    delete anyway means it starts cleaning up by itself once #15394 lands.
    Names take alphanumerics and underscores only.
    """
    resp = create_session.post(
        f"{base_url}api/organizations", json={"name": f"sdr_auto_org_{_suffix()}"}
    )
    if resp.status_code != 200:
        pytest.skip(f"cannot create a second org ({resp.status_code}); cross-org case cannot run")
    identifier = resp.json().get("identifier")
    assert identifier, f"created org has no identifier: {resp.text}"

    yield identifier

    create_session.delete(f"{base_url}api/organizations/{identifier}")


def _bulk_delete(session, base_url, ids, org=ORG_ID):
    return session.delete(f"{base_url}api/{org}/re_patterns/bulk", json={"ids": ids})


def test_sdr_09_bulk_delete_removes_every_listed_pattern(create_session, base_url, request):
    """Two unassociated patterns in one call: both reported successful, both gone."""
    names = [f"sdr_auto_bulk_{_suffix()}" for _ in range(2)]
    ids = []
    for name in names:
        created = _create_pattern(create_session, base_url, name, "[0-9]{16}")
        assert created.status_code == 200, f"setup: {created.status_code} {created.text}"
        pattern_id = _pattern_id(create_session, base_url, name)
        assert pattern_id, f"setup: {name} created but not in the list"
        ids.append(pattern_id)

    def _sweep():
        # Only reached if the bulk delete did not do its job; keeps a failed run
        # from leaving org-level patterns behind for the next one.
        for pattern_id in ids:
            create_session.delete(f"{base_url}api/{ORG_ID}/re_patterns/{pattern_id}")

    request.addfinalizer(_sweep)

    resp = _bulk_delete(create_session, base_url, ids)
    assert resp.status_code == 200, f"bulk delete failed: {resp.status_code} {resp.text}"

    body = resp.json()
    assert sorted(body.get("successful", [])) == sorted(ids), f"both ids should delete: {body}"
    assert body.get("unsuccessful") == [], f"nothing should fail: {body}"

    remaining = {p["id"] for p in _list_patterns(create_session, base_url)}
    assert not remaining & set(ids), f"patterns survived the bulk delete: {remaining & set(ids)}"


def test_sdr_10_bulk_delete_cannot_reach_a_pattern_in_another_org(
    create_session, base_url, other_org, request
):
    """A pattern owned by `default` survives a bulk delete sent as another org (#15361).

    Before the fix this deleted the pattern and answered success. The guard is
    `get_pattern_org(id)`: an id the calling org does not own is refused with
    "not found in current org" and nothing is removed.
    """
    name = f"sdr_auto_xorg_{_suffix()}"
    created = _create_pattern(create_session, base_url, name, "[0-9]{16}")
    assert created.status_code == 200, f"setup: {created.status_code} {created.text}"
    pattern_id = _pattern_id(create_session, base_url, name)
    assert pattern_id, f"setup: {name} created but not in the list"

    request.addfinalizer(
        lambda: create_session.delete(f"{base_url}api/{ORG_ID}/re_patterns/{pattern_id}")
    )

    resp = _bulk_delete(create_session, base_url, [pattern_id], org=other_org)
    assert resp.status_code == 200, f"bulk delete failed: {resp.status_code} {resp.text}"

    body = resp.json()
    assert body.get("successful") == [], \
        f"another org must not report deleting {pattern_id}: {body}"
    assert body.get("unsuccessful") == [pattern_id], f"the cross-org id should be refused: {body}"
    assert "not found in current org" in (body.get("err") or ""), \
        f"unexpected rejection reason: {body}"

    # The assertion the fix exists for: the pattern is still owned by its org.
    still_there = [p for p in _list_patterns(create_session, base_url) if p["id"] == pattern_id]
    assert still_there, f"{name} was deleted from {ORG_ID} by a request scoped to {other_org}"


def test_sdr_11_bulk_delete_is_all_or_nothing_when_one_id_is_in_use(
    create_session, base_url, redacted_stream, request
):
    """An associated id in the batch blocks the whole batch — the free pattern survives too.

    Not a nicety: the response envelope is shared with the pipelines and
    functions bulk routes, which do delete what they can, so the difference has
    to be pinned somewhere or a caller reading `unsuccessful` will assume the
    rest went through.
    """
    free_name = f"sdr_auto_bulk_free_{_suffix()}"
    created = _create_pattern(create_session, base_url, free_name, "[0-9]{16}")
    assert created.status_code == 200, f"setup: {created.status_code} {created.text}"
    free_id = _pattern_id(create_session, base_url, free_name)
    assert free_id, f"setup: {free_name} created but not in the list"

    request.addfinalizer(
        lambda: create_session.delete(f"{base_url}api/{ORG_ID}/re_patterns/{free_id}")
    )

    # redacted_stream's pattern is associated with a stream, so it cannot be deleted.
    resp = _bulk_delete(create_session, base_url, [free_id, redacted_stream["id"]])
    assert resp.status_code == 200, f"bulk delete failed: {resp.status_code} {resp.text}"

    body = resp.json()
    assert body.get("unsuccessful") == [redacted_stream["id"]], \
        f"the associated pattern should be the one refused: {body}"
    assert body.get("successful") == [], \
        f"the batch should delete nothing once an id fails validation: {body}"
    assert "associated" in (body.get("err") or "").lower(), f"unexpected reason: {body}"

    ids = {p["id"] for p in _list_patterns(create_session, base_url)}
    assert free_id in ids, "the free pattern was deleted despite the batch being refused"
    assert redacted_stream["id"] in ids, "the associated pattern was deleted"


def test_sdr_17_settings_and_regex_writes(
    create_session, base_url, reader_session, reader_email, redacted_stream
):
    api = f"{base_url}api/{ORG_ID}"
    stream, name, pid = (redacted_stream[k] for k in ("stream", "name", "id"))
    original = "[0-9]{16}"

    def edit(session, regex):
        return session.put(
            f"{api}/re_patterns/{pid}",
            json={"name": name, "description": "sdr auto test", "pattern": regex},
        )

    def change(session, policy):
        association = {
            "field": "body", "pattern_name": name, "description": "sdr auto test",
            "pattern": original, "pattern_id": pid, "policy": policy, "apply_at": "Both",
        }
        previous = "Redact" if policy == "Hash" else "Hash"
        return session.put(
            f"{api}/streams/{stream}/settings?type=logs",
            json={"pattern_associations": {
                "remove": [dict(association, policy=previous)], "add": [association],
            }},
        )

    def verify_writes(session):
        try:
            assert edit(session, "[0-9]{17}").status_code == 200
            assert change(session, "Hash").status_code == 200
        finally:
            assert edit(create_session, original).status_code == 200
            assert change(create_session, "Redact").status_code == 200

    verify_writes(create_session)
    if not create_session.get(f"{api}/config").json()["rbac_enabled"]:
        verify_writes(reader_session)
        return

    for response in (edit(reader_session, "[0-9]{17}"), change(reader_session, "Hash")):
        assert response.status_code == 403, response.text
        assert response.json()["error_code"] == "logs_unredacted_required"
    assert next(p for p in _list_patterns(create_session, base_url) if p["id"] == pid)["pattern"] == original
    schema = create_session.get(f"{api}/streams/{stream}/schema?type=logs").json()
    assert any(
        a["pattern_id"] == pid and a["field"] == "body" and a["policy"] == "Redact"
        for a in schema["pattern_associations"]
    )

    role = f"sdr_auto_grant_{_suffix()}"
    assert create_session.post(f"{api}/roles", json={"role": role}).status_code in (200, 201)
    try:
        grant = create_session.put(
            f"{api}/roles/{role}",
            json={
                "add": [{"object": f"logs_unredacted:{stream}", "permission": "AllowGet"}],
                "remove": [], "add_users": [reader_email], "remove_users": [],
            },
        )
        assert grant.status_code == 200, grant.text
        verify_writes(reader_session)
    finally:
        create_session.delete(f"{api}/roles/{role}")


def test_sdr_18_foreign_pattern_cannot_be_added(create_session, base_url, redacted_stream, other_org):
    stream = f"sdr_auto_foreign_{_suffix()}"
    api = f"{base_url}api/{other_org}"
    created = create_session.post(f"{api}/{stream}/_json", json=[{"body": "example"}])
    assert created.status_code == 200, created.text
    try:
        response = _associate(
            create_session, base_url, stream, "body", redacted_stream["id"],
            "[0-9]{16}", redacted_stream["name"], org=other_org,
        )
        assert response.status_code == 400, response.text
        assert "not found" in response.text
        schema = create_session.get(f"{api}/streams/{stream}/schema?type=logs")
        assert schema.status_code == 200
        assert not schema.json().get("pattern_associations")
    finally:
        create_session.delete(f"{api}/streams/{stream}?type=logs")
