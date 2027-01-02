"""The prebuilt Slack template is the rich card compiled into the binary, not a one-line fallback (#16974)."""

from __future__ import annotations

import json

from support.client import OpenObserveClient


def _prebuilt_slack(client: OpenObserveClient) -> dict:
    resp = client.get("alerts/templates/system/prebuilt")
    assert resp.status_code == 200, resp.text
    by_name = {t["name"]: t for t in resp.json()}
    assert "prebuilt_slack" in by_name, sorted(by_name)
    return by_name["prebuilt_slack"]


def test_prebuilt_slack_template_carries_the_blocks_body(client: OpenObserveClient):
    """openobserve#16974: release images lacked the JSON file, so every install fell back to `[status] name` only."""
    body = _prebuilt_slack(client)["body"]
    assert "{alert_name}" in body and "{stream_name}" in body, body
    # placeholders sit inside string values, so the stored body parses as JSON
    parsed = json.loads(body)
    assert parsed.get("blocks") and parsed.get("attachments"), parsed


def test_prebuilt_destinations_use_the_rich_template_names(client: OpenObserveClient):
    """openobserve#16974: the destination list and the template list must come from the same embedded config."""
    resp = client.get("alerts/destinations/prebuilt")
    assert resp.status_code == 200, resp.text
    slack = [d for d in resp.json() if "slack" in d["name"].lower()]
    assert slack, resp.text[:300]
    assert {d["template"] for d in slack} == {"prebuilt_slack"}, slack
