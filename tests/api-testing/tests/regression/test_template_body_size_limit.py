"""A template body over 5 MB is refused on save with a clear 400, and one at the limit is kept (#16971)."""

from __future__ import annotations

from collections.abc import Generator

import pytest

from support.client import OpenObserveClient
from support.factories import alert_template_payload, unique_name

BODY_MAX_BYTES = 5 * 1_048_576


@pytest.fixture
def created_templates(client: OpenObserveClient) -> Generator[list[str], None, None]:
    names: list[str] = []
    yield names
    for name in names:
        client.alerts.delete_template(name)


def test_template_body_over_the_limit_is_refused(client: OpenObserveClient, created_templates: list[str]):
    """openobserve#16971: an inline-image email body of any size was saved and then slowed every template read."""
    name = unique_name("pt_tmpl_big")
    created_templates.append(name)
    resp = client.post("alerts/templates", json=alert_template_payload(name=name, body="x" * (BODY_MAX_BYTES + 1)))
    assert resp.status_code == 400, f"{resp.status_code} {resp.text[:300]}"
    assert "5 MB" in resp.json()["message"], resp.text
    assert client.get(f"alerts/templates/{name}").status_code == 404, "a refused body must not be stored"


def test_template_body_at_the_limit_is_saved_and_a_larger_update_is_refused(
    client: OpenObserveClient, created_templates: list[str]
):
    """openobserve#16971: the limit is inclusive, and it also guards an update that grows an existing body."""
    name = unique_name("pt_tmpl_edge")
    created_templates.append(name)
    resp = client.post("alerts/templates", json=alert_template_payload(name=name, body="x" * BODY_MAX_BYTES))
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"

    resp = client.put(f"alerts/templates/{name}", json=alert_template_payload(name=name, body="y" * (BODY_MAX_BYTES + 1)))
    assert resp.status_code == 400, f"{resp.status_code} {resp.text[:300]}"
    stored = client.get(f"alerts/templates/{name}").json()
    assert stored["body"] == "x" * BODY_MAX_BYTES, "the refused update must leave the stored body alone"
