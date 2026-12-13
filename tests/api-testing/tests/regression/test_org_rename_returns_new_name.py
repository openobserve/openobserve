"""Renaming an organization answers with the new name and lists it  [#17649].

The rename read the organization back from an in-memory map that the cluster watch refreshes only after
the rename's own notice, so the answer could carry the previous name. Several renames in a row, each
right after a read that warms that map, make the stale answer show on one node.

OSS has no org delete, so the fresh org stays behind.
"""

import uuid

from support.client import OpenObserveClient
from support.wait import wait_until

RENAMES = 5


def test_rename_answers_and_lists_the_new_name(client: OpenObserveClient):
    suffix = uuid.uuid4().hex[:8]
    resp = client.post("api/organizations", prefix="", json={"name": f"rename_auto_{suffix}"})
    assert resp.status_code == 200, f"org create: {resp.status_code} {resp.text}"
    org = resp.json()["identifier"]

    for attempt in range(RENAMES):
        warm = client.get("api/organizations", prefix="")
        assert warm.status_code == 200, warm.text
        new_name = f"rename_auto_{suffix}_{attempt}"
        renamed = client.put("rename", org=org, json={"new_name": new_name})
        assert renamed.status_code == 200, f"rename {attempt}: {renamed.status_code} {renamed.text}"
        assert renamed.json()["name"] == new_name, f"rename {attempt} answered with a stale name: {renamed.json()}"

    final = f"rename_auto_{suffix}_{RENAMES - 1}"

    def listed_name() -> str | None:
        listed = client.get("api/organizations", prefix="")
        assert listed.status_code == 200, listed.text
        return {row["identifier"]: row["name"] for row in listed.json()["data"]}.get(org)

    wait_until(lambda: listed_name() == final, timeout=30, interval=1.0, msg=f"the org list never showed {final}")
