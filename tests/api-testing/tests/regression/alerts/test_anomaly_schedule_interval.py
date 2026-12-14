"""o2-enterprise#2578: an anomaly schedule off the histogram interval is refused at create; enterprise-only, skips on OSS."""
from __future__ import annotations

from http import HTTPStatus

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name

STREAM = "anomaly_schedule_validation"


@pytest.fixture(scope="module", autouse=True)
def _require_anomaly_detection(client: OpenObserveClient) -> None:
    if client.get("anomaly_detection", raise_for_status=False).status_code == HTTPStatus.NOT_FOUND:
        pytest.skip("anomaly detection is not available on this build (OSS)")


def _create(client: OpenObserveClient, schedule: str, histogram: str):
    body = {
        "name": unique_name("anomsched"), "stream_name": STREAM, "stream_type": "logs", "query_mode": "filters",
        "filters": [], "custom_sql": None, "detection_function": "avg", "detection_function_field": "latency_ms",
        "histogram_interval": histogram, "schedule_interval": schedule, "detection_window_seconds": 3600,
        "training_window_days": 7, "retrain_interval_days": 7, "percentile": 97, "alert_enabled": False,
        "enabled": False,
    }
    resp = client.post("anomaly_detection", json=body, raise_for_status=False)
    if resp.status_code == HTTPStatus.OK and resp.json().get("anomaly_id"):
        client.delete(f"anomaly_detection/{resp.json()['anomaly_id']}", raise_for_status=False)
    return resp


@pytest.mark.parametrize(
    ("schedule", "histogram", "needle"),
    [("1m", "5m", "must not be shorter"), ("4m", "5m", "must not be shorter"), ("59s", "1m", None), ("7m", "5m", "whole multiple")],
)
def test_a_schedule_that_does_not_fit_the_histogram_is_refused(client: OpenObserveClient, schedule, histogram, needle):
    resp = _create(client, schedule, histogram)
    assert resp.status_code == HTTPStatus.BAD_REQUEST, f"{schedule}/{histogram}: {resp.status_code} {resp.text[:300]}"
    if needle:
        assert needle in resp.text, resp.text[:300]


@pytest.mark.parametrize(("schedule", "histogram"), [("5m", "5m"), ("10m", "5m"), ("1m", "1m")])
def test_a_schedule_that_is_a_whole_multiple_is_accepted(client: OpenObserveClient, schedule, histogram):
    resp = _create(client, schedule, histogram)
    assert resp.status_code == HTTPStatus.OK, f"{schedule}/{histogram}: {resp.status_code} {resp.text[:300]}"
