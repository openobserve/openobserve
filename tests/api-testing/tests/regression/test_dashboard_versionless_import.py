"""A dashboard posted without `version` keeps its v1 panels, and a body that fits no shape is refused (#17137)."""

from __future__ import annotations

from collections.abc import Generator

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name


def _v1_body(title: str) -> dict:
    panel = {
        "id": "Panel_1",
        "type": "bar",
        "fields": {"stream": "s", "stream_type": "logs", "x": [], "y": [], "filter": []},
        "config": {"title": "p", "description": "", "show_legends": True},
        "query": "select 1",
        "customQuery": False,
    }
    return {"title": title, "description": "", "panels": [panel]}


@pytest.fixture
def created_ids(client: OpenObserveClient) -> Generator[list[str], None, None]:
    ids: list[str] = []
    yield ids
    for dashboard_id in ids:
        client.dashboards.delete(dashboard_id)


@pytest.mark.parametrize("extra", [{}, {"tabs": []}, {"tabs": None}], ids=["no-tabs", "empty-tabs", "null-tabs"])
def test_versionless_v1_import_keeps_its_panel(client: OpenObserveClient, created_ids: list[str], extra: dict):
    """openobserve#17137: the body was stored as a v8 dashboard with 0 panels and answered 200."""
    resp = client.post("dashboards", json={**_v1_body(unique_name("pt_v1_import")), **extra})
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
    stored = resp.json()
    dashboard_id = (stored.get("v1") or {}).get("dashboardId") or stored.get("dashboardId")
    if dashboard_id:
        created_ids.append(dashboard_id)
    assert "v1" in stored, stored
    assert stored["version"] == 1, stored
    assert [p["id"] for p in stored["v1"]["panels"]] == ["Panel_1"], stored


def test_versionless_import_of_an_unknown_panel_shape_is_refused(client: OpenObserveClient, created_ids: list[str]):
    """openobserve#17137: panels of neither shape were stored empty instead of refused."""
    title = unique_name("pt_v1_unknown")
    body = {"title": title, "description": "", "panels": [{"foo": 1}]}
    resp = client.post("dashboards", json=body)
    assert resp.status_code == 422, f"{resp.status_code} {resp.text[:300]}"
    assert "version" in resp.text, resp.text
    listed = [d for d in client.dashboards.list() if title in str(d)]
    assert not listed, f"a refused import must not store a dashboard: {listed}"
