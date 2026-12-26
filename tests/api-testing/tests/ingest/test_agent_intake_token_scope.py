"""An ingestion token is refused by the `/datadog/{org}` intake outside its org or while disabled (#16596)."""

from __future__ import annotations

import uuid

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from support.wait import wait_until
from tests.ingest.test_agent_intake_ingestion_token import KEY_HEADER, _intake

pytestmark = pytest.mark.serial


def _make_token(client: OpenObserveClient, org: str, name: str) -> str:
    resp = client.post("ingestion-tokens", json={"name": name, "description": ""}, org=org)
    assert resp.status_code in (200, 201), f"token create failed: {resp.status_code} {resp.text}"
    return resp.json()["data"]["token"]


def _logs_body(marker: str) -> list[dict]:
    return [{"message": marker, "service": "pyt-scope", "ddsource": "pytest", "status": "info"}]


def _has_marker(client: OpenObserveClient, org: str, marker: str) -> bool:
    sql = f"SELECT * FROM \"default\" WHERE body = '{marker}'"
    resp = client.search.sql(sql, minutes=30, org=org, raise_for_status=False)
    return resp.status_code == 200 and bool(resp.json().get("hits"))


@pytest.fixture(scope="module")
def org_a_token(client: OpenObserveClient) -> tuple[str, str]:
    # tokens have no DELETE endpoint, so one per module keeps the leftovers to one
    name = unique_name("pyt_scope_a")
    return name, _make_token(client, client.org, name)


@pytest.fixture(scope="module")
def org_b_token(client: OpenObserveClient) -> tuple[str, str]:
    # orgs have no working DELETE yet (#15241), so one per module keeps the leftovers to one
    resp = client.post("api/organizations", json={"name": unique_name("pytscopeorg")}, prefix="")
    assert resp.status_code == 200, f"org create failed: {resp.status_code} {resp.text}"
    identifier = resp.json()["identifier"]
    return identifier, _make_token(client, identifier, unique_name("pyt_scope_b"))


def test_org_b_token_stores_nothing_when_posted_to_org_a(client: OpenObserveClient, org_b_token: tuple[str, str]):
    """openobserve#16596: a token of another org must be refused on logs, series and traces, and leave no row behind."""
    org_b, token = org_b_token
    marker = f"pyt-scope-{uuid.uuid4().hex}"
    headers = {KEY_HEADER: token}
    posts = {
        "api/v2/logs": {"json": _logs_body(marker)},
        "api/v2/series": {"json": {"series": []}},
        "api/v0.2/traces": {"data": b"\x90", "headers": {**headers, "Content-Type": "application/msgpack"}},
    }
    for path, kwargs in posts.items():
        kwargs.setdefault("headers", headers)
        resp = _intake(client, "POST", f"{client.org}/{path}", **kwargs)
        assert resp.status_code == 403, f"{path}: {resp.status_code} {resp.text[:200]}"

    # the same token still works in its own org, so the refusals above are about the org, not the key
    own = _intake(client, "POST", f"{org_b}/api/v2/logs", headers, json=_logs_body(f"{marker}-own"))
    assert own.status_code in (200, 202), f"{own.status_code} {own.text}"
    wait_until(lambda: _has_marker(client, org_b, f"{marker}-own"), timeout=30, msg="own-org control log not stored")
    assert not _has_marker(client, client.org, marker), "a refused log reached the target org"
    assert not _has_marker(client, org_b, marker), "a refused log reached the token's own org"


def test_disabled_token_is_refused_at_once_and_works_again_when_enabled(
    client: OpenObserveClient, org_a_token: tuple[str, str]
):
    """openobserve#16596: disabling a token must take effect on the next intake request, and re-enabling must restore it."""
    name, token = org_a_token
    headers = {KEY_HEADER: token}
    marker = f"pyt-scope-toggle-{uuid.uuid4().hex}"

    def post(tag: str):
        return _intake(client, "POST", f"{client.org}/api/v2/logs", headers, json=_logs_body(f"{marker}-{tag}"))

    assert post("before").status_code in (200, 202)
    try:
        resp = client.patch(f"ingestion-tokens/{name}", json={"enabled": False})
        assert resp.status_code == 200, resp.text
        refused = post("disabled")
        assert refused.status_code == 403, f"{refused.status_code} {refused.text[:200]}"
        validate = _intake(client, "GET", f"{client.org}/api/v1/validate", headers)
        assert validate.status_code == 403, f"{validate.status_code} {validate.text[:200]}"
    finally:
        resp = client.patch(f"ingestion-tokens/{name}", json={"enabled": True})
        assert resp.status_code == 200, resp.text

    again = post("enabled")
    assert again.status_code in (200, 202), f"{again.status_code} {again.text[:200]}"
    wait_until(lambda: _has_marker(client, client.org, f"{marker}-enabled"), timeout=30, msg="re-enabled log not stored")
    assert not _has_marker(client, client.org, f"{marker}-disabled"), "a refused log was stored"
