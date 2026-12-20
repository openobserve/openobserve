"""POST /api/v2/{org}/alerts/evaluate ("Test it", openobserve#17703): status codes, results over seeded rows, no side effects.
Contract: the handler's OpenAPI doc in src/api/management/src/request/alerts/evaluate.rs; regression o2-enterprise#4078."""

from __future__ import annotations

import logging
from collections.abc import Callable, Generator
from typing import Any

import pytest

from helpers.webhook_sink import WebhookSink
from support.client import OpenObserveClient
from support.factories import alert_template_payload, unique_name, webhook_destination_payload
from support.wait import wait_until

from .multialert_helpers import now_us, simple_alert

logger = logging.getLogger(__name__)

SEEDED_ROWS = 4
PERIOD_MIN = 30
MINUTE_US = 60_000_000
PERIOD_US = PERIOD_MIN * MINUTE_US


def _dry_run_alert(stream: str, *, threshold: int, name: str | None = None) -> dict[str, Any]:
    """A count alert (no filter) on `stream` that fires when the window holds `threshold` rows or more."""
    alert = simple_alert(name or unique_name("dry_run"))
    alert["stream_name"] = stream
    alert["destinations"] = []
    alert["trigger_condition"].update(period=PERIOD_MIN, threshold=threshold, align_time=False)
    return alert


@pytest.fixture(scope="module")
def seeded_stream(client: OpenObserveClient) -> Generator[str, None, None]:
    stream = unique_name("eval_dry_run")
    at = now_us()
    client.streams.ingest_json(
        stream, [{"_timestamp": at - i * 1_000_000, "level": "error", "service": "dry-run"} for i in range(SEEDED_ROWS)]
    )
    try:
        wait_until(
            lambda: client.search.count(f'SELECT COUNT(*) AS count FROM "{stream}"') == SEEDED_ROWS,
            timeout=60,
            interval=1,
            msg=f"{SEEDED_ROWS} seeded rows searchable in {stream}",
        )
        yield stream
    finally:
        resp = client.streams.delete(stream)
        if resp.status_code != 200:
            logger.warning("seeded_stream cleanup failed for %s: %s", stream, resp.text)


@pytest.fixture
def saved_alert_ids(client: OpenObserveClient) -> Generator[list[str], None, None]:
    """Ids of alerts a refused save wrongly created, deleted after the test."""
    ids: list[str] = []
    yield ids
    for alert_id in ids:
        resp = client.alerts.delete(alert_id)
        if resp.status_code != 200:
            logger.warning("alert cleanup failed for %s: %s", alert_id, resp.text)


@pytest.fixture
def sink_destination(client: OpenObserveClient, webhook_sink: WebhookSink) -> Generator[str, None, None]:
    """A real destination whose every delivery lands in `webhook_sink` under the destination's own name."""
    template = unique_name("eval_tmpl")
    destination = unique_name("eval_dest")
    client.alerts.create_template(alert_template_payload(name=template))
    try:
        client.alerts.create_destination(
            {
                **webhook_destination_payload(name=destination, url=webhook_sink.url(destination), template=template),
                "type": "http",
            }
        )
        yield destination
    finally:
        for resp in (client.alerts.delete_destination(destination), client.alerts.delete_template(template)):
            if resp.status_code not in (200, 404):
                logger.warning("sink_destination cleanup failed: %s %s", resp.status_code, resp.text)


def test_seeded_rows_reaching_the_threshold_would_fire(client: OpenObserveClient, seeded_stream: str):
    at = now_us()
    resp = client.alerts.evaluate({"alert": _dry_run_alert(seeded_stream, threshold=SEEDED_ROWS), "times": [at]})

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert (body["query_type"], body["is_real_time"], body["truncated"]) == ("custom", False, False), body
    assert (body["start"], body["end"]) == (at - PERIOD_US, at), body
    assert len(body["checks"]) == 1, body
    check = body["checks"][0]
    assert (check["time"], check["window_start"], check["window_end"]) == (at, at - PERIOD_US, at), check
    assert (check["state"], check["fired"], check["matched"]) == ("firing", True, SEEDED_ROWS), check
    assert check["threshold"] == SEEDED_ROWS, check
    assert (check["error"], check["reason"]) == (None, None), check
    summary = body["summary"]
    assert (summary["checks"], summary["fired"], summary["errors"]) == (1, 1, 0), summary
    assert summary["first_fired_at"] == at == summary["last_fired_at"], summary


def test_threshold_above_the_seeded_count_would_not_fire(client: OpenObserveClient, seeded_stream: str):
    at = now_us()
    resp = client.alerts.evaluate({"alert": _dry_run_alert(seeded_stream, threshold=SEEDED_ROWS + 1), "times": [at]})

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert len(body["checks"]) == 1, body
    check = body["checks"][0]
    assert (check["state"], check["fired"], check["notified"]) == ("quiet", False, False), check
    assert (check["matched"], check["reason"]) == (SEEDED_ROWS, "below_threshold"), check
    assert check["error"] is None, check
    summary = body["summary"]
    assert (summary["checks"], summary["fired"], summary["notifications"]) == (1, 0, 0), summary
    assert summary["first_fired_at"] is None, summary


def test_times_list_runs_one_check_per_time(client: OpenObserveClient, seeded_stream: str):
    at = now_us()
    times = [at - 10 * MINUTE_US, at, at - 5 * MINUTE_US]
    resp = client.alerts.evaluate({"alert": _dry_run_alert(seeded_stream, threshold=1), "times": times})

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["summary"]["checks"] == len(times), body["summary"]
    assert sorted(c["time"] for c in body["checks"]) == sorted(times), body["checks"]
    assert body["summary"]["errors"] == 0, body["summary"]


def test_range_runs_a_check_every_step_from_start_to_end(client: OpenObserveClient, seeded_stream: str):
    end = now_us()
    step = 5 * MINUTE_US
    start = end - 30 * MINUTE_US
    body = {"alert": _dry_run_alert(seeded_stream, threshold=1), "start": start, "end": end, "step": step}
    resp = client.alerts.evaluate(body)

    assert resp.status_code == 200, resp.text
    result = resp.json()
    expected = [start + k * step for k in range(7)]
    assert sorted(c["time"] for c in result["checks"]) == expected, result["checks"]
    assert (result["summary"]["checks"], result["truncated"]) == (len(expected), False), result


def test_dry_run_saves_no_alert_and_sends_no_notification(
    client: OpenObserveClient, seeded_stream: str, sink_destination: str, webhook_sink: WebhookSink
):
    name = unique_name("dry_run_no_effect")
    assert client.alerts.list_for_stream(seeded_stream) == [], "no alert may exist on the seeded stream yet"
    alert = _dry_run_alert(seeded_stream, threshold=1, name=name)
    alert["destinations"] = [sink_destination]

    resp = client.alerts.evaluate({"alert": alert, "times": [now_us()]})

    assert resp.status_code == 200, resp.text
    check = resp.json()["checks"][0]
    assert (check["fired"], check["notified"]) == (True, True), f"the dry run must report a notification: {check}"
    assert client.alerts.list_for_stream(seeded_stream) == [], "a dry run must not save the alert"
    named = client.get("alerts", prefix="api/v2/", params={"alert_name_substring": name})
    assert named.status_code == 200, named.text
    assert named.json().get("list") == [], f"no alert named {name} may exist: {named.text}"
    assert webhook_sink.deliveries(sink_destination) == [], "a dry run must not notify its destination"

    sent = client.alerts.send_test_notification(
        {"type": "http", "url": webhook_sink.url(sink_destination), "method": "post", "body": "{}"}
    )
    assert sent.status_code == 200, sent.text
    assert sent.json().get("success") is True, f"control: the server must reach the sink: {sent.text}"
    assert len(webhook_sink.deliveries(sink_destination)) == 1, "control: the sink records what the server sends"


INVALID_REQUESTS: dict[str, Callable[[dict[str, Any], int], dict[str, Any]]] = {
    "times_and_range": lambda alert, at: {"alert": alert, "times": [at], "end": at},
    "start_after_end": lambda alert, at: {"alert": alert, "start": at, "end": at - MINUTE_US},
    "zero_step": lambda alert, at: {"alert": alert, "start": at - PERIOD_US, "end": at, "step": 0},
    "composite": lambda alert, at: {"alert": {**alert, "alert_type": "composite"}, "times": [at]},
    "anomaly_detection": lambda alert, at: {"alert": {**alert, "alert_type": "anomaly_detection"}, "times": [at]},
    "negative_pending_period": lambda alert, at: {"alert": {**alert, "pending_period_sec": -1}, "times": [at]},
}


@pytest.mark.parametrize("case", list(INVALID_REQUESTS))
def test_invalid_alert_or_schedule_is_refused_with_400(client: OpenObserveClient, seeded_stream: str, case: str):
    body = INVALID_REQUESTS[case](_dry_run_alert(seeded_stream, threshold=1), now_us())
    resp = client.alerts.evaluate(body)

    assert resp.status_code == 400, f"{case}: {resp.status_code} {resp.text}"
    assert client.alerts.list_for_stream(seeded_stream) == [], f"{case}: a refused dry run must save nothing"


def test_unknown_stream_is_refused_with_404(client: OpenObserveClient):
    stream = unique_name("eval_no_such_stream")
    resp = client.alerts.evaluate({"alert": _dry_run_alert(stream, threshold=1), "times": [now_us()]})

    assert resp.status_code == 404, f"{resp.status_code} {resp.text}"
    assert client.alerts.list_for_stream(stream) == [], "a refused dry run must save nothing"


MISSING_DESTINATION_CASES: dict[str, Callable[[str], dict[str, Any]]] = {
    "warning": lambda gone: {"warning_destinations": [gone]},
    "recovery": lambda gone: {"notify_on_recovery": True, "recovery_destinations": [gone]},
    "warning_and_recovery": lambda gone: {
        "warning_destinations": [gone],
        "notify_on_recovery": True,
        "recovery_destinations": [gone],
    },
    "destination": lambda gone: {"destinations": [gone]},
}


@pytest.mark.parametrize("case", list(MISSING_DESTINATION_CASES))
def test_dry_run_with_a_missing_destination_still_runs(client: OpenObserveClient, seeded_stream: str, case: str):
    """o2-enterprise#4078: Test it answered 404 when a warning or recovery destination had been deleted."""
    gone = unique_name("gone_dest")
    assert client.alerts.get_destination(gone).status_code == 404, f"precondition: {gone} must not exist"
    alert = {**_dry_run_alert(seeded_stream, threshold=1), **MISSING_DESTINATION_CASES[case](gone)}

    resp = client.alerts.evaluate({"alert": alert, "times": [now_us()]})

    assert resp.status_code == 200, f"{case}: a dry run sends nothing, so it must not 404: {resp.text}"
    assert "not found" not in resp.text.lower(), resp.text
    body = resp.json()
    assert (body["summary"]["checks"], body["summary"]["errors"]) == (1, 0), body["summary"]
    assert body["checks"][0]["fired"] is True, body["checks"][0]


@pytest.mark.parametrize("case", list(MISSING_DESTINATION_CASES))
def test_saving_with_a_missing_destination_is_still_refused(
    client: OpenObserveClient, seeded_stream: str, saved_alert_ids: list[str], case: str
):
    """Control for o2-enterprise#4078: only the dry run skips the destination check, a real save does not."""
    gone = unique_name("gone_dest")
    alert = {**_dry_run_alert(seeded_stream, threshold=1), **MISSING_DESTINATION_CASES[case](gone)}

    resp = client.alerts.create_in_folder(alert)
    if resp.status_code == 200:
        saved_alert_ids.append(resp.json().get("id"))

    assert resp.status_code == 404, f"{case}: {resp.status_code} {resp.text}"
    assert "alert destination" in resp.text.lower(), resp.text
    assert gone in resp.text, resp.text
    assert client.alerts.list_for_stream(seeded_stream) == [], f"{case}: the refused alert must not be saved"
