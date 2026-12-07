"""Query history is per user: another member of the org cannot list, star, delete or clear my entries."""

from __future__ import annotations

from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import unique_email, unique_name, user_payload

PASSWORD = "Complexpass#123"


@pytest.fixture(scope="module")
def people(client: OpenObserveClient) -> Generator[dict[str, OpenObserveClient], None, None]:
    # Both are org admins, so only entry ownership can keep them apart.
    created: list[str] = []
    try:
        members = {}
        for who in ("owner", "other"):
            email = unique_email(f"qh_{who}")
            resp = client.users.create(
                user_payload(
                    email=email, password=PASSWORD, first_name="Automation", last_name="TestUser", role="admin"
                )
            )
            assert resp.status_code == 200, f"create {who} {email}: {resp.status_code} {resp.text[:300]}"
            created.append(email)
            members[who] = OpenObserveClient(email=email, password=PASSWORD)
        yield members
    finally:
        failed = {email: r.status_code for email in created if (r := client.users.delete(email)).status_code != 200}
        assert not failed, f"user delete: {failed}"


@pytest.fixture
def entry(people: dict[str, OpenObserveClient]) -> Generator[dict[str, Any], None, None]:
    """One logs entry `owner` recorded; the owner deletes it afterwards if the test left it."""
    query = f'SELECT * FROM "{unique_name("qh_owner")}"'
    resp = people["owner"].post("query_history", json={"source": "logs", "query": query, "context": {}})
    assert resp.status_code == 200, f"owner record: {resp.status_code} {resp.text[:300]}"
    yield resp.json()
    cleanup = people["owner"].delete(f"query_history/{resp.json()['id']}")
    assert cleanup.status_code in (200, 404), f"owner delete: {cleanup.status_code} {cleanup.text[:300]}"


def _ids(member: OpenObserveClient) -> set[str]:
    resp = member.get("query_history?source=logs&limit=200")
    assert resp.status_code == 200, f"list: {resp.status_code} {resp.text[:300]}"
    return {e["id"] for e in resp.json()}


def _owner_entry(people: dict[str, OpenObserveClient], entry_id: str) -> dict[str, Any]:
    resp = people["owner"].get("query_history?source=logs&limit=200")
    assert resp.status_code == 200, f"owner list: {resp.status_code} {resp.text[:300]}"
    found = [e for e in resp.json() if e["id"] == entry_id]
    assert found, f"owner lost entry {entry_id}"
    return found[0]


def test_owner_lists_the_entry_and_another_member_does_not(people, entry):
    assert entry["id"] in _ids(people["owner"])
    assert entry["id"] not in _ids(people["other"])


def test_another_member_cannot_star_the_entry(people, entry):
    resp = people["other"].patch(f"query_history/{entry['id']}", json={"starred": True})
    assert resp.status_code == 404, f"other star: {resp.status_code} {resp.text[:300]}"
    assert _owner_entry(people, entry["id"])["starred"] is False


def test_another_member_cannot_delete_the_entry(people, entry):
    resp = people["other"].delete(f"query_history/{entry['id']}")
    assert resp.status_code == 404, f"other delete: {resp.status_code} {resp.text[:300]}"
    _owner_entry(people, entry["id"])


def test_another_members_clear_leaves_the_entry(people, entry):
    resp = people["other"].delete("query_history?source=logs&include_starred=true")
    assert resp.status_code == 200, f"other clear: {resp.status_code} {resp.text[:300]}"
    _owner_entry(people, entry["id"])


def test_owner_can_star_and_delete_the_entry(people, entry):
    resp = people["owner"].patch(f"query_history/{entry['id']}", json={"starred": True})
    assert resp.status_code == 200, f"owner star: {resp.status_code} {resp.text[:300]}"
    assert resp.json()["starred"] is True
    resp = people["owner"].delete(f"query_history/{entry['id']}")
    assert resp.status_code == 200, f"owner delete: {resp.status_code} {resp.text[:300]}"
    assert entry["id"] not in _ids(people["owner"])
