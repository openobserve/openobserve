"""o2-enterprise#3889 (OSS#17541): the Slack payload carries a top-level `text`, so push notifications are not "[no preview available]"."""
from __future__ import annotations

import pytest

from support.client import OpenObserveClient

SEVERITY_EMOJI = {"critical": "🔴", "ok": "🟢"}


def _preview(client: OpenObserveClient, title: str, channel: str = "slack", severity: str = "critical") -> dict:
    resp = client.post(
        "alerts/templates/preview",
        json={"definition": {"title": title, "body": "body {alert_name}"}, "channel": channel, "severity": severity},
    )
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
    return resp.json()["payload"]


def test_slack_payload_has_a_top_level_text_led_by_the_severity_emoji(client: OpenObserveClient):
    payload = _preview(client, "High error rate on {alert_name}")
    assert payload["text"] == "🔴 High error rate on Sample CPU alert", payload.get("text")
    assert _preview(client, "Recovered", severity="ok")["text"] == "🟢 Recovered"


def test_slack_text_escapes_markup_from_the_title(client: OpenObserveClient):
    text = _preview(client, "A & B <script>")["text"]
    assert "&amp;" in text, text
    assert "&lt;script&gt;" in text, text
    assert "<" not in text, f"raw markup survived: {text}"


def test_slack_text_is_clamped_to_a_short_preview(client: OpenObserveClient):
    text = _preview(client, "X" * 400)["text"]
    assert len(text) <= 152, len(text)
    assert text.endswith("…"), text[-5:]


def test_slack_text_falls_back_to_the_alert_name_for_an_empty_title(client: OpenObserveClient):
    assert _preview(client, "")["text"] == "🔴 Sample CPU alert"


@pytest.mark.parametrize("channel", ["teams_adaptivecard", "webhook"])
def test_other_channels_carry_no_slack_text(client: OpenObserveClient, channel: str):
    assert "text" not in _preview(client, "High error rate", channel)
