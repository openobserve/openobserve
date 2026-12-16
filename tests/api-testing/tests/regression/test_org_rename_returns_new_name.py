"""Renaming an organization answers with the new name and lists it (#17649)."""

import uuid

from support.client import OpenObserveClient
from support.wait import wait_until

RENAMES = 5
PREFIX = "rename_auto_"
# The list defaults to 100 orgs, and older runs left one org each behind.
LIST_PARAMS = {"page_size": 100000}


def _reuse_or_create_org(client: OpenObserveClient) -> str:
    # Org delete is cloud-only, so every run renames the same org instead of leaving a new one.
    listed = client.get("api/organizations", prefix="", params=LIST_PARAMS)
    assert listed.status_code == 200, listed.text
    for row in listed.json()["data"]:
        if row["name"].startswith(PREFIX):
            return row["identifier"]
    resp = client.post("api/organizations", prefix="", json={"name": f"{PREFIX}{uuid.uuid4().hex[:8]}"})
    assert resp.status_code == 200, f"org create: {resp.status_code} {resp.text}"
    return resp.json()["identifier"]


def test_rename_answers_and_lists_the_new_name(client: OpenObserveClient):
    suffix = uuid.uuid4().hex[:8]
    org = _reuse_or_create_org(client)

    for attempt in range(RENAMES):
        warm = client.get("api/organizations", prefix="", params=LIST_PARAMS)
        assert warm.status_code == 200, warm.text
        new_name = f"{PREFIX}{suffix}_{attempt}"
        renamed = client.put("rename", org=org, json={"new_name": new_name})
        assert renamed.status_code == 200, f"rename {attempt}: {renamed.status_code} {renamed.text}"
        assert renamed.json()["name"] == new_name, f"rename {attempt} answered with a stale name: {renamed.json()}"

    final = f"{PREFIX}{suffix}_{RENAMES - 1}"

    def listed_name() -> str | None:
        listed = client.get("api/organizations", prefix="", params=LIST_PARAMS)
        assert listed.status_code == 200, listed.text
        return {row["identifier"]: row["name"] for row in listed.json()["data"]}.get(org)

    wait_until(lambda: listed_name() == final, timeout=30, interval=1.0, msg=f"the org list never showed {final}")
