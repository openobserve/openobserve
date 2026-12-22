"""A template list right after a save or delete shows that write (#16425)."""

from __future__ import annotations

from support.client import OpenObserveClient
from support.factories import unique_name


def _listed(client: OpenObserveClient) -> set[str]:
    resp = client.get("alerts/templates")
    assert resp.status_code == 200, resp.text
    return {t["name"] for t in resp.json()}


ROUNDS = 10


def test_list_shows_a_saved_template_and_drops_a_deleted_one_at_once(client: OpenObserveClient):
    """openobserve#16425: the local cache lagged the DB write until the watcher re-read it, so an immediate list was stale.

    The lag is a race, so each round uses a fresh name and the list must show its own write at once.
    """
    names = [unique_name(f"pyt_16425_{i}") for i in range(ROUNDS)]
    try:
        for name in names:
            payload = {"name": name, "type": "http", "title": "", "body": '{"text":"{alert_name}"}'}
            resp = client.post("alerts/templates", json=payload)
            assert resp.status_code == 200, resp.text
            assert name in _listed(client), f"saved template {name} missing from the list that follows it"

            resp = client.delete(f"alerts/templates/{name}")
            assert resp.status_code == 200, resp.text
            assert name not in _listed(client), f"deleted template {name} still in the list that follows it"
    finally:
        for name in names:
            client.delete(f"alerts/templates/{name}")
