"""Command K resource search reads each module's cache: new resources appear and deleted ones go (openobserve#17531)."""

from __future__ import annotations

from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import dashboard_payload, unique_name
from support.wait import wait_until


@pytest.fixture
def named_resources(client: OpenObserveClient) -> Generator[dict[str, str], None, None]:
    prefix = unique_name("ptres").replace("-", "_")
    dashboard = client.dashboards.create(dashboard_payload(title=f"{prefix}_dash"))
    dashboard_id = (dashboard.get("v8") or dashboard.get("v5") or dashboard)["dashboardId"]
    function = f"{prefix}_fn"
    resp = client.post("functions", json={"name": function, "function": ".a = 1\n.", "params": "row", "transType": 0})
    assert resp.status_code == 200, resp.text
    yield {"prefix": prefix, "dashboard_id": dashboard_id, "function": function}
    client.dashboards.delete(dashboard_id)
    client.delete(f"functions/{function}")


def _hits(client: OpenObserveClient, q: str) -> list[dict[str, Any]]:
    resp = client.get("resources/_search", params={"q": q})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert all(s["status"] == "complete" for s in body["sources"]), body["sources"]
    return body["hits"]


def test_resource_search_finds_new_resources_and_drops_deleted_ones(
    client: OpenObserveClient, named_resources: dict[str, str]
):
    """openobserve#17531: the private catalog was replaced by module caches; hits must still track every change."""
    prefix, dashboard_id = named_resources["prefix"], named_resources["dashboard_id"]
    hits = wait_until(
        lambda: (h := _hits(client, prefix)) and len(h) == 2 and h, timeout=15, msg=f"{prefix} resources not found"
    )
    by_type = {h["type"]: h for h in hits}
    assert set(by_type) == {"dashboard", "function"}, hits
    assert by_type["dashboard"]["id"] == dashboard_id, by_type["dashboard"]
    assert by_type["dashboard"]["name"] == f"{prefix}_dash", by_type["dashboard"]
    assert by_type["dashboard"]["folder_id"] == "default", by_type["dashboard"]
    assert by_type["function"]["name"] == named_resources["function"], by_type["function"]

    resp = client.dashboards.delete(dashboard_id)
    assert resp.status_code == 200, resp.text
    remaining = wait_until(
        lambda: (h := _hits(client, prefix)) and len(h) == 1 and h, timeout=15, msg="deleted dashboard still found"
    )
    assert [h["type"] for h in remaining] == ["function"], remaining
