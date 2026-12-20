"""Under a tripped disk circuit breaker the legacy /_hec route answers 503 so senders retry (#17345); needs the breaker leg."""

from __future__ import annotations

import json

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name


@pytest.fixture(scope="session")
def ingest_data():
    # Overrides the root autouse seed ingest, which a tripped breaker rejects by design.
    return None


@pytest.fixture(scope="module", autouse=True)
def require_tripped_breaker(client: OpenObserveClient):
    resp = client.post(
        "v1/logs", json={"resourceLogs": [{"scopeLogs": [{"logRecords": [{"body": {"stringValue": "p"}}]}]}]}
    )
    assert resp.status_code == 503, (
        f"the disk circuit breaker must be tripped (OTLP/HTTP answered {resp.status_code}); "
        "run via the api_regression otlp_grpc_backpressure leg"
    )


def test_hec_answers_an_overload_with_503(client: OpenObserveClient):
    """openobserve#17345: an overload refusal was answered 400 'Incorrect index', so HEC senders dropped the batch."""
    stream = unique_name("pt_hec_overload")
    resp = client.post("_hec", data=json.dumps({"index": stream, "event": {"msg": "refused"}}).encode())
    assert resp.status_code == 503, f"an overload must be retryable: {resp.status_code} {resp.text}"
    assert resp.json()["code"] == 503, resp.text
