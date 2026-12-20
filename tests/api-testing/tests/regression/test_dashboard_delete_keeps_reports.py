"""openobserve#17055 item 1: deleting a dashboard removes only the reports that cover nothing else."""
from __future__ import annotations

import time
from collections.abc import Generator

import pytest

from support.client import OpenObserveClient
from support.factories import dashboard_payload, unique_name

V2 = "api/v2/"


def _report_ids_by_name(client: OpenObserveClient) -> dict[str, str]:
    resp = client.get("reports", prefix=V2)
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
    return {row["name"]: row["report_id"] for row in resp.json()}


def _dashboards_of(client: OpenObserveClient, report_id: str) -> list[str] | None:
    resp = client.get(f"reports/{report_id}", prefix=V2)
    if resp.status_code == 404:
        return None
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
    return sorted(d["dashboard"] for d in resp.json()["dashboards"])


@pytest.fixture
def made(client: OpenObserveClient) -> Generator[dict[str, list[str]], None, None]:
    created: dict[str, list[str]] = {"reports": [], "dashboards": []}
    yield created
    for report_id in created["reports"]:
        client.delete(f"reports/{report_id}", prefix=V2)
    for dashboard_id in created["dashboards"]:
        client.dashboards.delete(dashboard_id)


def test_deleting_a_dashboard_keeps_reports_that_cover_another_dashboard(
    client: OpenObserveClient, made: dict[str, list[str]]
):
    def dashboard() -> str:
        body = client.dashboards.create(dashboard_payload(title=unique_name("pyt_rep_dash")))
        made["dashboards"].append(body["v8"]["dashboardId"])
        return made["dashboards"][-1]

    def report(dashboard_ids: list[str]) -> str:
        name = unique_name("pyt_rep")
        resp = client.post("reports", prefix=V2, json={
            "name": name, "title": name, "orgId": client.org, "description": "", "message": "", "enabled": False,
            "start": int(time.time() * 1_000_000), "frequency": {"type": "once", "interval": 1, "cron": ""},
            "dashboards": [{"dashboard": d, "folder": "default", "tabs": ["default"], "variables": []}
                           for d in dashboard_ids],
            "destinations": [{"email": "pyt-report@test.invalid"}], "mediaType": "Pdf",
        })
        assert resp.status_code == 200, f"report create: {resp.status_code} {resp.text[:300]}"
        report_id = _report_ids_by_name(client)[name]
        made["reports"].append(report_id)
        return report_id

    x, y = dashboard(), dashboard()
    both, only_x, only_y = report([x, y]), report([x]), report([y])
    assert _dashboards_of(client, both) == sorted([x, y])

    deleted = client.dashboards.delete(x)
    assert deleted.status_code == 200, f"{deleted.status_code} {deleted.text[:300]}"
    made["dashboards"].remove(x)

    assert _dashboards_of(client, both) == [y], "a report covering another dashboard was deleted or kept the deleted one"
    assert _dashboards_of(client, only_x) is None, "a report covering only the deleted dashboard was kept"
    assert _dashboards_of(client, only_y) == [y]
