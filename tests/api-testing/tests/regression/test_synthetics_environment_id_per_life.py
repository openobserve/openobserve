"""A synthetics environment re-created under a deleted one's name gets a new id, not '{org}/{name}' (#17693)."""

from __future__ import annotations

from support.client import OpenObserveClient
from support.factories import unique_name


def _create(client: OpenObserveClient, name: str) -> dict:
    resp = client.synthetics.create_environment({"name": name, "description": "id per life"})
    assert resp.status_code == 200, resp.text
    return resp.json()


def _force_delete(client: OpenObserveClient, name: str) -> None:
    resp = client.delete(f"synthetics/environments/{name}?force=true")
    assert resp.status_code == 200, resp.text


def test_recreated_environment_gets_a_new_id_and_none_of_the_old_variables(client: OpenObserveClient):
    name = unique_name("envlife").replace("_", "-")
    first = _create(client, name)
    try:
        var = client.synthetics.create_environment_variable(
            name, {"name": "FIRST_LIFE_VAR", "value": "v1", "description": "", "example": "", "tags": []}
        )
        assert var.status_code == 200, var.text
        _force_delete(client, name)
        assert name not in [e["name"] for e in client.synthetics.list_environments().json()]

        second = _create(client, name)

        assert second["id"] != first["id"], (first, second)
        assert second["id"] != f"{client.org}/{name}", second
        listed = client.synthetics.list_environment_variables(name)
        assert listed.status_code == 200, listed.text
        assert listed.json() == [], listed.text
    finally:
        client.delete(f"synthetics/environments/{name}?force=true")
