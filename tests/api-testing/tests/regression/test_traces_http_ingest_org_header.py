"""HTTP trace ingest writes into the path org, never the org an `organization` header names (o2-enterprise#3711)."""

from __future__ import annotations

import time
import uuid
from collections.abc import Generator

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, time_window, unique_name
from support.wait import wait_until

# `_meta` as the other tenant: orgs have no DELETE route, so a new org would leak one per run.
OTHER_ORG = "_meta"
ORG_HEADER = "organization"


@pytest.fixture
def stream(client: OpenObserveClient) -> Generator[str, None, None]:
    name = unique_name("pytest_trace_org_header")
    yield name
    for org in ("default", OTHER_ORG):
        client.delete(f"streams/{name}?type=traces", org=org, raise_for_status=False)


def _payload(trace_id: str, service: str) -> dict:
    now_ns = time.time_ns() - 30 * 10**9
    span = {
        "traceId": trace_id,
        "spanId": uuid.uuid4().hex[:16],
        "name": "org-header-probe",
        "kind": 2,
        "startTimeUnixNano": str(now_ns),
        "endTimeUnixNano": str(now_ns + 1_000_000),
        "status": {"code": 0},
    }
    resource = {"attributes": [{"key": "service.name", "value": {"stringValue": service}}]}
    return {"resourceSpans": [{"resource": resource, "scopeSpans": [{"scope": {"name": "pytest"}, "spans": [span]}]}]}


def _trace_hits(client: OpenObserveClient, org: str, stream: str, trace_id: str) -> list[dict]:
    start, end = time_window(minutes=15)
    sql = f"SELECT trace_id FROM \"{stream}\" WHERE trace_id = '{trace_id}'"
    resp = client.post(
        "_search",
        params={"type": "traces"},
        json=search_payload(sql, start_time=start, end_time=end),
        org=org,
        raise_for_status=False,
    )
    return resp.json().get("hits", []) if resp.status_code == 200 else []


def _stream_names(client: OpenObserveClient, org: str) -> set[str]:
    resp = client.get("streams", params={"type": "traces"}, org=org)
    assert resp.status_code == 200, f"listing {org} traces streams failed: {resp.status_code} {resp.text}"
    return {entry["name"] for entry in resp.json().get("list", [])}


def test_organization_header_does_not_redirect_http_trace_ingest(client: OpenObserveClient, stream: str):
    trace_id = uuid.uuid4().hex
    resp = client.post(
        "v1/traces",
        json=_payload(trace_id, stream),
        headers={"Content-Type": "application/json", "stream-name": stream, ORG_HEADER: OTHER_ORG},
        org="default",
        raise_for_status=False,
    )
    assert resp.status_code == 200, f"trace ingest failed: {resp.status_code} {resp.text}"

    wait_until(
        lambda: _trace_hits(client, "default", stream, trace_id),
        timeout=60,
        msg=f"the span never became searchable in the path org default/{stream}",
    )
    assert stream not in _stream_names(client, OTHER_ORG), (
        f"the span was also written into {OTHER_ORG}, the org the header named"
    )
    assert not _trace_hits(client, OTHER_ORG, stream, trace_id)
