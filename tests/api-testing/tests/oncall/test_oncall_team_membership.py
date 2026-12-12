"""A team always has a member: create needs one, the last member takes the team with them, and
the org-removal warning names what goes.

R2: a create without members is a 400 and leaves nothing behind.
R4: removing the last member deletes the team, or is a 409 naming why when the team must stay.
R7: `leave-impact` takes everyone being removed together and only reads.
L3: `delete-blocker` says beforehand whether removing a team's only member would be refused.

The refusal case uses an alert naming the team, not the org's default team: the default is
org-wide state that other on-call modules read while they run in parallel.
"""

from __future__ import annotations

from typing import Any

import pytest

from support.client import OpenObserveClient

from .oncall_helpers import OnCallClient, make_user, paging_alert, uniq


@pytest.fixture(scope="module")
def pair(client: OpenObserveClient, oncall_org: str, oncall: OnCallClient) -> tuple[str, str]:
    """Two org users on no team yet, so leave-impact answers only about teams made here."""
    emails = []
    for role in ("user", "viewer"):
        email, _ = make_user(client, oncall_org, role)
        oncall.users.append(email)
        emails.append(email)
    return emails[0], emails[1]


def blocked_team(oncall: OnCallClient, member: str) -> tuple[str, str]:
    """A one-member team that cannot be deleted, because a (disabled) alert names it."""
    name = uniq("oncall_pt_kept")
    team_id = oncall.team_id(name, members=[member])
    stream = uniq("oncall_pt_kept")
    assert oncall.seed_rows(stream, [{"latency": 1}]).status_code == 200
    alert = paging_alert(uniq("oncall_pt_kept"), stream, oncall_team=team_id)
    alert["enabled"] = False
    created = oncall.create_alert(alert)
    assert created.status_code == 200, created.text
    return team_id, name


def leave_impact(oncall: OnCallClient, *emails: str) -> dict[str, Any]:
    resp = oncall.oc("GET", "leave-impact", params={"user_emails": ",".join(emails)})
    assert resp.status_code == 200, resp.text
    return resp.json()


@pytest.mark.parametrize("members", [None, [], ["  "]], ids=["absent", "empty", "blank"])
def test_a_team_without_a_member_is_refused_and_not_created(oncall: OnCallClient, members):
    """R2."""
    name = uniq("oncall_pt_nobody")
    body: dict[str, Any] = {"name": name, "timezone": "UTC"}
    if members is not None:
        body["members"] = members
    resp = oncall.oc("POST", "teams", json=body)
    assert resp.status_code == 400, f"{resp.status_code} {resp.text}"
    assert "at least one member" in resp.text, resp.text
    listed = oncall.oc("GET", "teams")
    assert listed.status_code == 200, listed.text
    assert name not in {t["name"] for t in listed.json()}, "a refused create left a team behind"


def test_removing_a_member_who_is_not_the_last_keeps_the_team(oncall: OnCallClient, pair):
    """R4: only the last member takes the team."""
    first, second = pair
    team_id = oncall.staffed_team([first, second])
    resp = oncall.remove_member(team_id, second)
    assert resp.status_code == 200, resp.text
    assert resp.json()["team_deleted"] is False, resp.text
    assert oncall.oc("GET", f"teams/{team_id}").status_code == 200


def test_removing_the_last_member_deletes_the_team(oncall: OnCallClient, pair):
    """R4."""
    first, _ = pair
    team_id = oncall.staffed_team([first])
    resp = oncall.remove_member(team_id, first)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["team_deleted"] is True, body
    assert "team was deleted" in body["message"], body
    assert oncall.oc("GET", f"teams/{team_id}").status_code == 404


def test_the_last_member_of_a_team_that_must_stay_is_refused_and_stays(oncall: OnCallClient, pair):
    """R4: the refusal names the member, the team and the blocker, and changes nothing."""
    first, _ = pair
    team_id, name = blocked_team(oncall, first)
    resp = oncall.remove_member(team_id, first)
    assert resp.status_code == 409, f"{resp.status_code} {resp.text}"
    assert first in resp.text, resp.text
    assert name in resp.text, resp.text
    assert first in {m["user_email"] for m in oncall.members(team_id)}


def test_delete_blocker_says_beforehand_whether_the_team_must_stay(oncall: OnCallClient, pair):
    """L3: the same reason the delete would give, read without changing anything."""
    first, _ = pair
    free_id = oncall.staffed_team([first])
    free = oncall.oc("GET", f"teams/{free_id}/delete-blocker")
    assert free.status_code == 200, free.text
    assert free.json() == {"blocked": False, "reason": None}

    kept_id, kept = blocked_team(oncall, first)
    blocked = oncall.oc("GET", f"teams/{kept_id}/delete-blocker")
    assert blocked.status_code == 200, blocked.text
    assert blocked.json()["blocked"] is True, blocked.text
    assert kept in blocked.json()["reason"], blocked.text
    assert oncall.oc("GET", f"teams/{kept_id}").status_code == 200, "the read deleted nothing"

    missing = oncall.oc("GET", "teams/no_such_team/delete-blocker")
    assert missing.status_code == 404, f"{missing.status_code} {missing.text}"


def test_leave_impact_takes_the_users_together_and_reads_only(oncall: OnCallClient, pair):
    """R7: a team of exactly the two leaving is deleted; a team that must stay is left empty."""
    first, second = pair
    shared_id = oncall.staffed_team([first, second], name=uniq("oncall_pt_shared"))
    shared = oncall.oc("GET", f"teams/{shared_id}").json()["name"]
    _, kept = blocked_team(oncall, second)

    alone = leave_impact(oncall, first)
    assert shared not in alone["deleted_teams"], "one of two members leaving does not take the team"

    both = leave_impact(oncall, first, second)
    assert shared in both["deleted_teams"], both
    left_empty = {entry["team"]: entry["reason"] for entry in both["left_empty"]}
    assert kept in left_empty, both
    assert left_empty[kept], "a team left empty says why"
    assert {m["user_email"] for m in oncall.members(shared_id)} == {first, second}, "leave-impact wrote"


def test_leave_impact_for_nobody_is_empty(oncall: OnCallClient):
    """R7: no names, no teams."""
    assert leave_impact(oncall) == {"deleted_teams": [], "left_empty": []}
