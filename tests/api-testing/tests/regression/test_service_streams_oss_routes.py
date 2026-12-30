"""The service-catalog routes exist in the OSS build and answer the enterprise-only 403, not a 404 (#16359)."""

from __future__ import annotations

import pytest

from support.client import OpenObserveClient


@pytest.mark.parametrize(
    ("method", "path"),
    [("GET", "service_streams/_analytics"), ("POST", "service_streams/_correlate"), ("DELETE", "service_streams/_reset")],
)
def test_service_catalog_route_answers_403_in_oss(client: OpenObserveClient, method: str, path: str):
    """openobserve#16359: the routes were registered only in the enterprise build, so OSS answered 404 and the UI broke."""
    if client.build_type() != "opensource":
        pytest.skip("the 403 stub is the OSS build's answer")
    kwargs = {"json": {}} if method == "POST" else {}
    resp = client.request(method, path, **kwargs)
    assert resp.status_code == 403, f"{method} {path}: {resp.status_code} {resp.text[:200]}"
    assert "enterprise" in resp.json()["message"].lower(), resp.text
