"""Incident list filters, labels, recurring groups, insights, recorded resolutions and status updates."""
from __future__ import annotations

import time
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient

from .multialert_helpers import AlertsClient, uniq

DAY_MICROS = 24 * 60 * 60 * 1_000_000


def _update(alerts: AlertsClient, incident_id: str, body: dict[str, Any]):
    return alerts._v2("PATCH", f"alerts/incidents/{incident_id}/update", json=body)


def _listed(alerts: AlertsClient, **params: Any) -> dict[str, Any]:
    resp = alerts._v2("GET", "alerts/incidents", params={"limit": 1000, **params})
    assert resp.status_code == 200, resp.text
    return resp.json()


def _ids(alerts: AlertsClient, **params: Any) -> set[str]:
    return {incident["id"] for incident in _listed(alerts, **params)["incidents"]}


def _events(alerts: AlertsClient, incident_id: str) -> list[dict[str, Any]]:
    resp = alerts._v2("GET", f"alerts/incidents/{incident_id}/events")
    assert resp.status_code == 200, resp.text
    return resp.json()["events"]


@pytest.fixture(scope="module")
def alerts(client: OpenObserveClient) -> AlertsClient:
    config = client.get("config")
    assert config.status_code == 200, config.text
    if not config.json().get("incidents_enabled"):
        pytest.skip("incidents are off: an opensource build, or O2_INCIDENTS_ENABLED=false")
    return AlertsClient(client)


@pytest.fixture(scope="module")
def pair(alerts: AlertsClient) -> Generator[dict[str, str], None, None]:
    """An open P1 and a P3 resolved with a cause, both with one word of their own in the title."""
    word = uniq("inclist")
    ids: dict[str, str] = {}
    try:
        for severity in ("P1", "P3"):
            body = {"title": f"{word} {severity}", "severity": severity,
                    "service": uniq("svc_inclist"), "where_key": word}
            resp = alerts._v2("POST", "alerts/incidents", json=body)
            assert resp.status_code == 201, resp.text
            ids[severity] = resp.json()["incident_id"]
        resolution = {"cause": "noisy_threshold", "note": "Raised the threshold"}
        resp = _update(alerts, ids["P3"], {"status": "resolved", "resolution": resolution})
        assert resp.status_code == 200, resp.text
        yield {"word": word, **ids}
    finally:
        for incident_id in ids.values():
            _update(alerts, incident_id, {"status": "resolved"})


def test_the_list_filters_and_counts_every_severity(alerts, pair):
    found = _listed(alerts, q=pair["word"], severity="P1")
    assert [incident["id"] for incident in found["incidents"]] == [pair["P1"]]
    assert found["total"] == 1, found
    assert (found["severity_counts"]["P1"], found["severity_counts"]["P3"]) == (1, 1), found

    assert _ids(alerts, q=pair["word"], status="open,acknowledged") == {pair["P1"]}
    since = int(time.time() * 1_000_000) - DAY_MICROS
    assert _ids(alerts, q=pair["word"], resolved_since=since) == {pair["P3"]}


def test_the_search_also_finds_a_severity_and_a_status(alerts, pair):
    by_severity = _ids(alerts, q="P1")
    assert pair["P1"] in by_severity and pair["P3"] not in by_severity
    by_status = _ids(alerts, q="resolved")
    assert pair["P3"] in by_status and pair["P1"] not in by_status


def test_an_opening_alert_nobody_has_matches_nothing(alerts, pair):
    assert _ids(alerts, opening_alert=uniq("no_such_alert")) == set()


@pytest.mark.parametrize("params", [
    {"status": "closed"}, {"severity": "P9"}, {"ai": "done"}, {"sort": "title"},
    {"order": "up"}, {"labels": "service"},
])
def test_an_unknown_filter_value_is_refused(alerts, params):
    resp = alerts._v2("GET", "alerts/incidents", params=params)
    assert resp.status_code == 400, resp.text


def test_a_resolution_is_kept_on_the_incident_and_its_timeline(alerts, pair):
    resp = alerts._v2("GET", f"alerts/incidents/{pair['P3']}")
    assert resp.status_code == 200, resp.text
    incident = resp.json().get("incident", resp.json())
    assert incident["resolve_cause"] == "noisy_threshold", incident
    assert incident["resolve_note"] == "Raised the threshold", incident
    assert incident["resolved_by"], incident

    closes = [event for event in _events(alerts, pair["P3"]) if event["type"] == "Resolved"]
    assert len(closes) == 1, closes
    assert closes[0]["data"]["cause"] == "noisy_threshold", closes
    assert closes[0]["data"]["user_id"] == incident["resolved_by"], closes


def test_a_bad_resolution_is_refused_and_leaves_the_incident_open(alerts, pair):
    for resolution in ({"cause": "gremlins"}, {"note": "x" * 2_001}):
        resp = _update(alerts, pair["P1"], {"status": "resolved", "resolution": resolution})
        assert resp.status_code == 400, resp.text
    resp = _update(alerts, pair["P1"], {"status": "acknowledged", "resolution": {"note": "x"}})
    assert resp.status_code == 400, resp.text
    assert pair["P1"] in _ids(alerts, q=pair["word"], status="open")


def test_labels_name_the_open_incidents_values(alerts, pair):
    resp = alerts._v2("GET", "alerts/incidents/labels", params={"status": "open"})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert isinstance(body["cut"], bool), body
    assert all(label["key"] and label["count"] > 0 for label in body["labels"]), body


def test_recurring_groups_are_counted_in_a_bounded_window(alerts, pair):
    resp = alerts._v2("GET", "alerts/incidents/recurring", params={"days": 7})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["total"] >= len(body["groups"]), body
    assert all(group["count"] >= 2 for group in body["groups"]), body
    for days in (0, 91):
        resp = alerts._v2("GET", "alerts/incidents/recurring", params={"days": days})
        assert resp.status_code == 400, resp.text


def test_insights_agree_with_the_list(alerts, pair):
    resp = alerts._v2("GET", "alerts/incidents/insights", params={"days": 7})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert len(body["new_per_day"]) == 7, body
    resolved = body["resolved"]
    parts = resolved["automatic"] + resolved["by_person"] + resolved["not_recorded"]
    assert resolved["total"] == parts, resolved
    assert resolved["by_person"] >= 1, resolved
    assert sum(body["open"]["by_severity"].values()) == body["open"]["total"], body["open"]

    resp = alerts._v2("GET", "alerts/incidents/insights", params={"days": 8})
    assert resp.status_code == 400, resp.text


def test_a_status_update_is_checked_and_kept_on_the_timeline(alerts, pair):
    path = f"alerts/incidents/{pair['P1']}/events/status_update"
    now = int(time.time() * 1_000_000)
    for body in ({"message": " "}, {"message": "Late", "next_update_at": now - DAY_MICROS},
                 {"message": "Far", "next_update_at": now + 31 * DAY_MICROS}):
        resp = alerts._v2("POST", path, json=body)
        assert resp.status_code == 400, resp.text

    message = uniq("Working on it")
    resp = alerts._v2("POST", path, json={"message": message, "next_update_at": now + DAY_MICROS})
    assert resp.status_code == 200, resp.text
    updates = [event for event in _events(alerts, pair["P1"]) if event["type"] == "status_update"]
    assert [event["data"]["message"] for event in updates] == [message], updates
