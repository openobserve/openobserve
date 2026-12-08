"""openobserve#17055 items 5/7/8: writes to a deleted dashboard do not resurrect it, same-hash saves race to one winner, version-less imports keep their panels."""
from __future__ import annotations

import json
from collections.abc import Generator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from support.client import OpenObserveClient
from support.factories import dashboard_payload, panel_payload, unique_name

REPO_ROOT = Path(__file__).resolve().parents[4]
AZURE_V1_EXPORT = REPO_ROOT / "tests" / "test-data" / "dashboardAzure.json"
PARALLEL_SAVES = 8


@pytest.fixture
def made(client: OpenObserveClient) -> Generator[list[str], None, None]:
    dashboard_ids: list[str] = []
    yield dashboard_ids
    for dashboard_id in dashboard_ids:
        client.dashboards.delete(dashboard_id)


def _dashboard_id(body: dict) -> str:
    for value in body.values():
        if isinstance(value, dict) and value.get("dashboardId"):
            return value["dashboardId"]
    raise AssertionError(f"no dashboardId in {str(body)[:300]}")


def _new_dashboard(client: OpenObserveClient, made: list[str]) -> str:
    tabs = [{"tabId": "default", "name": "Default", "panels": []}]
    body = client.dashboards.create(dashboard_payload(title=unique_name("pyt_cond"), tabs=tabs))
    made.append(_dashboard_id(body))
    return made[-1]


def _panel(suffix: str) -> dict:
    return panel_payload(stream="x", sql="SELECT 1 AS x, 1 AS y", x_alias="x", y_alias="y", panel_id=f"pyt_{suffix}")


def _panel_count(client: OpenObserveClient, dashboard_id: str) -> int:
    body = client.dashboards.get(dashboard_id).json()
    stored = body[f"v{body['version']}"]
    if body["version"] == 8:
        return sum(len(tab.get("panels", [])) for tab in stored.get("tabs", []))
    return len(stored.get("panels", []))


def test_same_hash_saves_have_exactly_one_winner(client: OpenObserveClient, made: list[str]):
    dashboard_id = _new_dashboard(client, made)
    fresh = client.dashboards.hash(dashboard_id)
    control = client.dashboards.add_panel(dashboard_id, _panel("control"), hash=fresh, folder="default")
    assert control.status_code == 200, f"{control.status_code} {control.text[:300]}"

    stale = client.dashboards.hash(dashboard_id)
    with ThreadPoolExecutor(PARALLEL_SAVES) as pool:
        codes = list(pool.map(
            lambda i: client.dashboards.add_panel(
                dashboard_id, _panel(f"race{i}"), hash=stale, folder="default"
            ).status_code,
            range(PARALLEL_SAVES),
        ))

    assert codes.count(200) == 1, f"expected exactly one winner, got {sorted(codes)}"
    assert _panel_count(client, dashboard_id) == 2, "control panel plus the single winner"


def test_writes_to_a_deleted_dashboard_do_not_resurrect_it(client: OpenObserveClient, made: list[str]):
    dashboard_id = _new_dashboard(client, made)
    body = client.dashboards.get(dashboard_id).json()
    stale = body["hash"]
    put_body = dict(body["v8"], title=unique_name("pyt_zombie"))

    deleted = client.dashboards.delete(dashboard_id)
    assert deleted.status_code == 200, f"{deleted.status_code} {deleted.text[:300]}"
    made.remove(dashboard_id)

    put = client.put(f"dashboards/{dashboard_id}", params={"hash": stale, "folder": "default"}, json=put_body)
    add = client.dashboards.add_panel(dashboard_id, _panel("zombie"), hash=stale, folder="default")
    assert (put.status_code, add.status_code) == (404, 404), f"PUT {put.status_code}, add-panel {add.status_code}"
    assert client.dashboards.get(dashboard_id).status_code == 404, "the dashboard was re-inserted"


def _import(client: OpenObserveClient, made: list[str], body: dict):
    resp = client.post("dashboards", json=body)
    if resp.status_code == 200:
        made.append(_dashboard_id(resp.json()))
    return resp


def test_version_less_import_keeps_its_panels(client: OpenObserveClient, made: list[str]):
    v1_export = json.loads(AZURE_V1_EXPORT.read_text())
    assert "version" not in v1_export
    expected = len(v1_export["panels"])
    assert expected > 0

    for extra in ({}, {"tabs": []}):
        resp = _import(client, made, {**v1_export, **extra, "title": unique_name("pyt_imp_v1")})
        assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
        assert _panel_count(client, made[-1]) == expected, f"panels dropped on import with {extra or 'no extras'}"

    control = _import(client, made, dashboard_payload(title=unique_name("pyt_imp_v8")))
    assert control.status_code == 200, f"{control.status_code} {control.text[:300]}"


def test_import_with_neither_shape_is_refused(client: OpenObserveClient, made: list[str]):
    body = {"title": unique_name("pyt_imp_bad"), "description": "", "panels": [{"id": "p", "type": "bar", "title": "p"}]}
    resp = _import(client, made, body)
    assert resp.status_code == 422, f"{resp.status_code} {resp.text[:300]}"
