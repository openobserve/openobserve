"""openobserve#17470: an alert's warning_destinations are checked at save and survive a round trip."""

from __future__ import annotations

from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from tests.alerts.test_v2 import _alert_payload, _destination_payload


@pytest.fixture
def warning_destination(client: OpenObserveClient, temp_alert_prereqs: dict[str, str]) -> Generator[str, None, None]:
    name = unique_name("pyt_warn_dest")
    resp = client.post("alerts/destinations", json=_destination_payload(name, temp_alert_prereqs["template_name"]))
    assert resp.status_code == 200, resp.text
    yield name
    client.delete(f"alerts/destinations/{name}")


def _payload(prereqs: dict[str, str], warning: list[str]) -> dict[str, Any]:
    payload = _alert_payload(
        name=unique_name("pyt_warn_alert"),
        folder_id=prereqs["folder_id"],
        template=prereqs["template_name"],
        destination=prereqs["destination_name"],
        enabled=False,
    )
    payload["warning_destinations"] = warning
    return payload


def _create(client: OpenObserveClient, prereqs: dict[str, str], payload: dict[str, Any]):
    return client.post(f"alerts?folder={prereqs['folder_id']}", prefix="api/v2/", json=payload)


def _names_in_folder(client: OpenObserveClient, folder_id: str) -> list[str]:
    resp = client.get(f"alerts?folder={folder_id}", prefix="api/v2/")
    assert resp.status_code == 200, resp.text
    return [row.get("name") for row in resp.json().get("list", [])]


def test_missing_warning_destination_is_refused_at_save(client: OpenObserveClient, temp_alert_prereqs: dict[str, str]):
    missing = unique_name("pyt_warn_missing")
    payload = _payload(temp_alert_prereqs, [missing])
    resp = _create(client, temp_alert_prereqs, payload)
    if resp.status_code == 200:
        client.delete(f"alerts/{resp.json()['id']}", prefix="api/v2/")
    assert resp.status_code == 404, resp.text
    assert f"Alert destination {missing} not found" in resp.json()["message"], resp.text
    assert payload["name"] not in _names_in_folder(client, temp_alert_prereqs["folder_id"]), "alert saved anyway"


def test_warning_destinations_round_trip(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], warning_destination: str
):
    resp = _create(client, temp_alert_prereqs, _payload(temp_alert_prereqs, [warning_destination]))
    assert resp.status_code == 200, resp.text
    alert_id = resp.json()["id"]
    try:
        got = client.get(f"alerts/{alert_id}", prefix="api/v2/")
        assert got.status_code == 200, got.text
        body = got.json()
        assert body.get("warning_destinations") == [warning_destination], body
        assert body.get("destinations") == [temp_alert_prereqs["destination_name"]], body
    finally:
        client.delete(f"alerts/{alert_id}", prefix="api/v2/")


def test_clearing_warning_destinations_goes_back_to_one_route(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], warning_destination: str
):
    payload = _payload(temp_alert_prereqs, [warning_destination])
    resp = _create(client, temp_alert_prereqs, payload)
    assert resp.status_code == 200, resp.text
    alert_id = resp.json()["id"]
    try:
        payload["warning_destinations"] = []
        put = client.put(f"alerts/{alert_id}?folder={temp_alert_prereqs['folder_id']}", prefix="api/v2/", json=payload)
        assert put.status_code == 200, put.text
        body = client.get(f"alerts/{alert_id}", prefix="api/v2/").json()
        assert body.get("warning_destinations") == [], body
        assert body.get("destinations") == [temp_alert_prereqs["destination_name"]], body
    finally:
        client.delete(f"alerts/{alert_id}", prefix="api/v2/")
