"""o2-enterprise#3566 (OSS rows): stale alert saves conflict, a cross-org PUT 404s, alert folder names are case-insensitively unique."""
from __future__ import annotations

import uuid
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name


def _alert_payload(*, name: str, template: str, destination: str) -> dict[str, Any]:
    return {
        "name": name,
        "row_template": template,
        "stream_type": "logs",
        "stream_name": "stream_pytest_data",
        "is_real_time": False,
        "context_attributes": {},
        "query_condition": {
            "conditions": [{"column": "log", "operator": "=", "value": "200", "type": None, "id": str(uuid.uuid4())}],
            "search_event_type": "ui",
            "sql": "",
            "promql": "",
            "type": "custom",
            "promql_condition": None,
            "vrl_function": None,
            "multi_time_range": [],
        },
        "trigger_condition": {
            "period": 10,
            "operator": ">=",
            "frequency": 1,
            "cron": "",
            "threshold": 3,
            "silence": 10,
            "frequency_type": "minutes",
            "timezone": "UTC",
            "tolerance_in_secs": 0,
        },
        "org_id": "default",
        "destinations": [destination],
        "enabled": False,
        "description": "alert edit conflict test",
        "folderId": "default",
    }


@pytest.fixture
def alert(client: OpenObserveClient, make_destination, template_name) -> Generator[tuple[str, dict], None, None]:
    payload = _alert_payload(
        name=unique_name("pyt_conflict"),
        template=template_name,
        destination=make_destination(),
    )
    resp = client.post("alerts?folder=default", prefix="api/v2/", json=payload)
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
    alert_id = resp.json()["id"]
    yield alert_id, payload
    client.delete(f"alerts/{alert_id}", prefix="api/v2/")


def _get(client: OpenObserveClient, alert_id: str) -> dict:
    resp = client.get(f"alerts/{alert_id}", prefix="api/v2/")
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
    return resp.json()


def _save(client: OpenObserveClient, alert_id: str, current: dict, silence: int, if_match: str | None):
    body = {**current, "trigger_condition": {**current["trigger_condition"], "silence": silence}}
    body.pop("version", None)
    headers = {} if if_match is None else {"If-Match": if_match}
    return client.put(f"alerts/{alert_id}", prefix="api/v2/", json=body, headers=headers)


def test_stale_if_match_is_a_conflict_and_keeps_the_first_change(client: OpenObserveClient, alert):
    alert_id, _ = alert
    first = _get(client, alert_id)
    version = first["version"]

    saved = _save(client, alert_id, first, 33, f'"{version}"')
    assert saved.status_code == 200, f"{saved.status_code} {saved.text[:300]}"
    assert saved.headers.get("ETag"), "a conditional save returns the new ETag"

    stale = _save(client, alert_id, first, 44, f'"{version}"')
    assert stale.status_code == 409, f"{stale.status_code} {stale.text[:300]}"
    assert "alert_edit_conflict" in stale.text, stale.text[:300]
    assert _get(client, alert_id)["trigger_condition"]["silence"] == 33, "the stale save overwrote the first change"


@pytest.mark.parametrize("if_match", [None, "*"])
def test_unconditional_saves_are_not_conflicts(client: OpenObserveClient, alert, if_match):
    alert_id, _ = alert
    current = _get(client, alert_id)
    assert _save(client, alert_id, current, 33, f'"{current["version"]}"').status_code == 200

    resp = _save(client, alert_id, _get(client, alert_id), 55, if_match)
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
    assert _get(client, alert_id)["trigger_condition"]["silence"] == 55


def test_garbage_if_match_is_a_bad_request(client: OpenObserveClient, alert):
    alert_id, _ = alert
    resp = _save(client, alert_id, _get(client, alert_id), 66, '"notanumber"')
    assert resp.status_code == 400, f"{resp.status_code} {resp.text[:300]}"


@pytest.fixture(scope="module")
def other_org(client: OpenObserveClient) -> str:
    resp = client.post("api/organizations", prefix="", json={"name": f"pyt_conflict_{uuid.uuid4().hex[:8]}"})
    assert resp.status_code == 200, f"org create: {resp.status_code} {resp.text[:300]}"
    return resp.json()["identifier"]


def test_put_through_another_orgs_path_is_404_and_changes_nothing(client: OpenObserveClient, alert, other_org):
    alert_id, _ = alert
    before = _get(client, alert_id)
    body = {k: v for k, v in before.items() if k != "version"}
    body["trigger_condition"] = {**body["trigger_condition"], "silence": 77}

    cross = client.put(f"alerts/{alert_id}", prefix="api/v2/", org=other_org, json=body)
    assert cross.status_code == 404, f"{cross.status_code} {cross.text[:300]}"
    assert _get(client, alert_id)["trigger_condition"]["silence"] == before["trigger_condition"]["silence"]

    own = client.put(f"alerts/{alert_id}", prefix="api/v2/", json=body)
    assert own.status_code == 200, f"control: {own.status_code} {own.text[:300]}"


def test_alert_folder_names_are_unique_ignoring_case(client: OpenObserveClient):
    created: list[str] = []

    def make(name: str):
        resp = client.post("folders/alerts", prefix="api/v2/", json={"name": name, "description": ""})
        if resp.status_code == 200:
            created.append(resp.json()["folderId"])
        return resp

    base = unique_name("pytFolder")
    try:
        first = make(base)
        assert first.status_code == 200, f"{first.status_code} {first.text[:300]}"
        other = make(unique_name("pytOther"))
        assert other.status_code == 200, f"control: {other.status_code} {other.text[:300]}"

        variant = make(base.swapcase())
        assert variant.status_code == 400, f"{variant.status_code} {variant.text[:300]}"

        own_name = client.put(
            f"folders/alerts/{created[0]}", prefix="api/v2/", json={"name": base, "description": "same name"}
        )
        assert own_name.status_code == 200, f"{own_name.status_code} {own_name.text[:300]}"
        clash = client.put(
            f"folders/alerts/{created[1]}", prefix="api/v2/", json={"name": base.upper(), "description": ""}
        )
        assert clash.status_code == 400, f"{clash.status_code} {clash.text[:300]}"
    finally:
        for folder_id in created:
            client.delete(f"folders/alerts/{folder_id}", prefix="api/v2/")
