"""A policy save naming a channel from a newer release is refused, and the stored ladder is kept (openobserve#17425, o2-enterprise#3824)."""

from __future__ import annotations

import copy

import pytest

from .oncall_helpers import OnCallClient

pytestmark = pytest.mark.enterprise

NEWER_CHANNEL_REFUSAL = (
    "This team's escalation policy uses a channel from a newer release. Edit it in a region that has been upgraded."
)


def test_policy_with_a_newer_release_channel_is_refused_and_the_ladder_kept(oncall: OnCallClient):
    team = oncall.team_id()
    before = oncall.get_policy(team)
    assert before.status_code == 200, before.text
    rungs = before.json()["rungs"]
    assert rungs, "a new team starts with a generated ladder"
    edited = copy.deepcopy(rungs)
    edited[0]["channels"] = [*edited[0]["channels"], "carrier_pigeon"]

    refused = oncall.set_policy(team, edited)

    assert refused.status_code == 400, refused.text
    assert refused.json()["message"] == NEWER_CHANNEL_REFUSAL, refused.text
    after = oncall.get_policy(team)
    assert after.status_code == 200, after.text
    assert after.json()["rungs"] == rungs
