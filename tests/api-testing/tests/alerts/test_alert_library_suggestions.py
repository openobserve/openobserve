"""GET /api/{org}/alerts/library/suggestions (openobserve#17703): shape, limit, refusals and the "already set up" mark.
Contract: the handler's OpenAPI doc in src/api/management/src/request/alerts/library.rs and its response schema."""

from __future__ import annotations

import logging
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from support.wait import wait_until

logger = logging.getLogger(__name__)

# The fields the Alert Library's k8s-events pack reads, so its entries fit this schema under another stream name.
K8S_EVENT_ROW = {
    "k8s_resource_name": "events",
    "body_object_type": "Warning",
    "body_object_reason": "OOMKilling",
    "k8s_cluster": "api-test",
    "k8s_namespace_name": "default",
    "event_name": "pod.oom",
}
COLUMNS = set(K8S_EVENT_ROW) | {"_timestamp"}
DEFAULT_LIMIT = 4
NEVER_PREFILLED = ("name", "destinations", "folder_id")


def _library_rows(body: dict[str, Any]) -> list[dict[str, Any]]:
    return [s for s in body["suggestions"] if s["kind"] == "library"]


@pytest.fixture(scope="module")
def library_stream(client: OpenObserveClient) -> Generator[str, None, None]:
    """A logs stream whose schema fits several library entries; waits for the node's library index."""
    stream = unique_name("lib_k8s_events")
    client.streams.ingest_json(stream, [K8S_EVENT_ROW])

    def ready() -> bool:
        resp = client.alerts.library_suggestions(stream_type="logs", stream_name=stream, limit=50)
        return resp.status_code == 200 and resp.json()["library"] == "ready" and resp.json()["stream"]["schema_read"]

    try:
        wait_until(ready, timeout=180, interval=10, msg=f"library index ready and {stream} schema read")
        yield stream
    finally:
        resp = client.streams.delete(stream)
        if resp.status_code != 200:
            logger.warning("library_stream cleanup failed for %s: %s", stream, resp.text)


@pytest.fixture
def created_alert_ids(client: OpenObserveClient) -> Generator[list[str], None, None]:
    ids: list[str] = []
    yield ids
    for alert_id in ids:
        resp = client.alerts.delete(alert_id)
        if resp.status_code != 200:
            logger.warning("alert cleanup failed for %s: %s", alert_id, resp.text)


def test_suggestions_for_a_stream_have_the_documented_shape(client: OpenObserveClient, library_stream: str):
    resp = client.alerts.library_suggestions(stream_type="logs", stream_name=library_stream, limit=50)

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["stream"] == {"type": "logs", "name": library_stream, "schema_read": True}, body["stream"]
    assert body["library"] == "ready", body["library"]
    assert body["library_version"], body["library_version"]
    counts = body["counts"]
    assert counts["fits"] + counts["likely"] == counts["total"], counts
    assert 2 <= counts["total"] <= 50, f"the k8s-events pack must fit this schema: {counts}"

    library = _library_rows(body)
    starters = [s for s in body["suggestions"] if s["kind"] == "starter"]
    assert len(library) == counts["total"], f"limit=50 returns every library match: {counts}"
    assert len(starters) == counts["starters"], counts
    assert body["suggestions"] == library + starters, "library matches come first, then the starters"
    for row in library:
        assert row["alert_type"] == "scheduled", row["id"]
        assert set(row["matched_fields"]) <= COLUMNS, (row["id"], row["matched_fields"])
        assert (row["stream_swap"] or {}).get("will_use") == library_stream, (row["id"], row["stream_swap"])
        assert row["prefill"]["stream_name"] == library_stream, (row["id"], row["prefill"].get("stream_name"))
        assert not set(NEVER_PREFILLED) & set(row["prefill"]), (row["id"], sorted(row["prefill"]))
        assert row["already_set_up"] == [], (row["id"], row["already_set_up"])
    for row in starters:
        assert (row["alert_type"], row["library"]) == ("scheduled", None), row


def test_limit_caps_the_library_rows_but_counts_cover_all(client: OpenObserveClient, library_stream: str):
    every = client.alerts.library_suggestions(stream_type="logs", stream_name=library_stream, limit=50)
    one = client.alerts.library_suggestions(stream_type="logs", stream_name=library_stream, limit=1)
    default = client.alerts.library_suggestions(stream_type="logs", stream_name=library_stream)

    for resp in (every, one, default):
        assert resp.status_code == 200, resp.text
    total = every.json()["counts"]["total"]
    assert total >= 2, f"the limit is only observable with two matches or more: {every.json()['counts']}"
    assert len(_library_rows(one.json())) == 1, one.json()["suggestions"]
    assert len(_library_rows(default.json())) == min(DEFAULT_LIMIT, total), default.json()["suggestions"]
    for resp in (one, default):
        assert resp.json()["counts"]["total"] == total, resp.json()["counts"]
        assert resp.json()["counts"]["starters"] == every.json()["counts"]["starters"], resp.json()["counts"]


@pytest.mark.parametrize(
    "params",
    [
        {"stream_type": "bogus"},
        {"alert_type": "bogus"},
        {"stream_type": None},
        {"stream_name": None},
    ],
    ids=["bad_stream_type", "bad_alert_type", "no_stream_type", "no_stream_name"],
)
def test_bad_or_missing_params_are_refused_with_400(client: OpenObserveClient, library_stream: str, params: dict):
    query = {"stream_type": "logs", "stream_name": library_stream, **params}
    resp = client.alerts.library_suggestions(**query)

    assert resp.status_code == 400, f"{params}: {resp.status_code} {resp.text}"


def test_unknown_stream_is_refused_with_404(client: OpenObserveClient):
    resp = client.alerts.library_suggestions(stream_type="logs", stream_name=unique_name("lib_no_such_stream"))

    assert resp.status_code == 404, f"{resp.status_code} {resp.text}"


def test_an_installed_library_alert_is_marked_already_set_up(
    client: OpenObserveClient, library_stream: str, created_alert_ids: list[str]
):
    before = client.alerts.library_suggestions(stream_type="logs", stream_name=library_stream, limit=50)
    assert before.status_code == 200, before.text
    entry = _library_rows(before.json())[0]
    assert entry["already_set_up"] == [], entry
    name = unique_name("lib_installed")

    created = client.alerts.create_in_folder({**entry["prefill"], "name": name, "destinations": [], "enabled": False})
    assert created.status_code == 200, f"the prefill of {entry['id']} must save: {created.text}"
    alert_id = created.json()["id"]
    created_alert_ids.append(alert_id)
    stored = client.alerts.get(alert_id)
    assert stored.status_code == 200, stored.text
    assert stored.json()["stream_name"] == library_stream, stored.text

    after = client.alerts.library_suggestions(stream_type="logs", stream_name=library_stream, limit=50)
    assert after.status_code == 200, after.text
    row = next((r for r in _library_rows(after.json()) if r["id"] == entry["id"]), None)
    assert row is not None, f"{entry['id']} must still be suggested"
    assert row["already_set_up"] == [{"alert_id": alert_id, "name": name}], row["already_set_up"]
    assert after.json()["counts"]["already_set_up"] == before.json()["counts"]["already_set_up"] + 1, after.json()[
        "counts"
    ]
