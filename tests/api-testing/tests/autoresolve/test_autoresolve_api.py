"""
AutoResolve REST API (/api/v2/{org}/autoresolve/*): the routes and the ways a run ends.

ENTERPRISE ONLY. The agent is helpers/autoresolve_agent_mock.py, a script instead of a model, so every run is
deterministic: it plans two options (a dry run, a change), runs the approved steps and reports `worked`.
`[af-step:fail]` in the goal fails the first step, `[af-verdict:worse]` reports `worse`.

- End states: Decline, Lapsed (needs O2_AUTORESOLVE_APPROVAL_WAIT_MINUTES=1 on the server), Step failed, Worse.
- A refused decision answers 403 with the people who may decide (`approvers`), or 409 when it is out of date.
- The routes o2-ai reports through refuse a person, whatever the person's rights.
- A link to an alert needs no Slack channel: a run an alert starts then waits for approval on its page, where the
  approve route decides it. A refusal carries `reason`, a word that stays when its sentence is reworded.
- The firing path: a scheduled alert is switched on and fires within its first minute; a firing that opens an incident
  waits for the analysis helpers/o2ai_mock.py serves behind the agent mock (`analysis` fixture).
- On demand: a person starts a run on an alert they may update, or on an incident, whose finished analysis the run is
  handed; `GET runs` lists the runs on one alert or one incident.

All artifacts are namespaced `ar-api-*`; toolsets, saved AutoResolves, users and roles are deleted on teardown, and a run
still waiting for approval is declined.
"""

import os
import time

import pytest
import requests

from helpers.autoresolve_agent_mock import STEP_FAILURE
from support.sse import read_sse_frames
from support.wait import wait_until

from .conftest import MOCK_URL, ORG_ID, RUN_TIMEOUT, WAITING, change_option, skip_or_fail, unique

ROOT_EMAIL = os.environ.get("ZO_ROOT_USER_EMAIL", "").lower()
# The server's sweep job runs every 30 s; a lapsed run is found by the next sweep after its deadline.
LAPSE_TIMEOUT = 150
MAX_DEADLINE_AHEAD_US = 2 * 60 * 1_000_000
# An alert is first evaluated within a scheduler pass of being switched on; the slack covers a slow runner.
FIRING_TIMEOUT = 180
# Long enough to read the run while it still waits for the analysis.
ANALYSIS_HOLD_SECS = 10
# Long enough to switch the alert off while the run still waits; the sweep or the end of the analysis then ends the run.
OVERTAKEN_HOLD_SECS = 20
# The sweep that ends a waiting run nobody wants any more runs every 30 s.
SWEEP_TIMEOUT = 90
# The retries of one check take seconds; the alert's next check comes a minute later.
RETRY_WATCH_SECS = 75
ONE_AUTOMATIC = "{} already starts when this alert fires. An alert that opens incidents can start only one AutoResolve."
REAL_TIME_LINKED = "A real-time alert cannot start an AutoResolve. Remove its AutoResolves first: {}."
TWO_AUTOMATIC = "{} already start when this alert fires. An alert that opens incidents can start only one AutoResolve."
# How a run that waits for its analysis is ended, and the state and reason it ends with.
WAIT_ENDED_BY = {
    "a person cancels it": ("declined", "Cancelled by {who} while it waited for the incident analysis"),
    "its link is paused": ("failed", "Its alert link was paused before this run started."),
    "its link is removed": ("failed", "Its alert link was removed before this run started."),
}


def _now_us():
    return int(time.time() * 1_000_000)


# ---------------------------------------------------------------------------
# End states
# ---------------------------------------------------------------------------


def test_a_declined_run_records_who_declined_it_and_when(api, new_run):
    run = new_run()

    resp = api.decline(run)

    assert resp.status_code == 204, resp.text
    ended = api.wait_for(run["id"], ("declined",))
    assert ended["declined_by"].lower() == ROOT_EMAIL
    assert ended["declined_at_us"]
    assert ended["declined_at_us"] == ended["ended_at_us"]
    assert ended["approved_by"] is None
    assert ended["chosen_option_id"] is None
    # No option was chosen, so `steps` stays empty; the plan's own steps were proposed while it waited.
    assert ended["steps"] == []
    states = {step["state"] for option in ended["plan"]["options"] for step in option["steps"]}
    assert states == {"not_run"}


def test_a_run_nobody_decides_lapses_and_can_no_longer_be_approved(api, new_run):
    run = new_run()
    deadline = run["approval_deadline_us"]
    if deadline is None or deadline - _now_us() > MAX_DEADLINE_AHEAD_US:
        skip_or_fail("The approval window is longer than 2 minutes: start the server with O2_AUTORESOLVE_APPROVAL_WAIT_MINUTES=1.")

    lapsed = api.wait_for(run["id"], ("lapsed",), timeout=LAPSE_TIMEOUT)

    assert lapsed["state"] == "lapsed"
    assert lapsed["approved_by"] is None
    resp = api.approve(run, change_option(run))
    assert resp.status_code == 409, resp.text
    assert api.run(run["id"])["state"] == "lapsed"


def test_a_failed_step_ends_the_run_as_step_failed(api, new_run):
    run = new_run("[af-step:fail]")

    resp = api.approve(run, change_option(run))

    assert resp.status_code == 204, resp.text
    ended = api.wait_for(run["id"], ("step_failed",))
    failed = [step for step in ended["steps"] if step["state"] == "failed"]
    assert len(failed) == 1, ended["steps"]
    assert STEP_FAILURE in failed[0]["error"]
    assert failed[0]["kind"] == "change"


def test_a_change_that_made_things_worse_ends_as_worse_and_can_be_replanned(api, new_run):
    run = new_run("[af-verdict:worse]")

    resp = api.approve(run, change_option(run))

    assert resp.status_code == 204, resp.text
    ended = api.wait_for(run["id"], ("worse",))
    assert ended["outcome"]["verdict"] == "worse"
    # A follow-up without a correction kind starts a new planning turn.
    resp = api.post(f"runs/{run['id']}/replan", {"note": "That made it worse; try another fix."})
    assert resp.status_code == 204, resp.text
    again = wait_until(lambda: (r := api.run(run["id"]))["state"] == WAITING and r, timeout=60, msg="no new plan after the replan")
    assert again["plan"]["fingerprint"] != run["plan"]["fingerprint"]


# ---------------------------------------------------------------------------
# 403 with the approvers' names, and 409
# ---------------------------------------------------------------------------


def test_a_user_who_may_not_approve_is_refused_and_told_who_may(api, new_run, rbac):
    run = new_run()
    user = api.as_user(rbac["session"])
    p, q = rbac["roles"]["p"], rbac["roles"]["q"]
    # OpenFGA tuple writes are not read-your-writes: the module grant is what opens the run.
    def reads_run():
        resp = user.get(f"runs/{run['id']}")
        assert resp.status_code == 200, f"{resp.status_code} {resp.text[:200]}"
        return resp.json()

    seen = wait_until(reads_run, timeout=60, msg="the module grant never reached the user")
    assert seen["can_approve"] is False

    for resp in (user.approve(run, change_option(run)), user.decline(run)):
        assert resp.status_code == 403, resp.text
        body = resp.json()
        assert body["code"] == 403
        approvers = body["approvers"]
        assert {"kind": "role", "name": p} in approvers
        assert {"kind": "role", "name": q} not in approvers, "a role without the approve grant is no approver"
        assert approvers[-1] == {"kind": "org_admins", "name": "Org admins"}
    assert api.run(run["id"])["state"] == WAITING


def test_a_decision_that_is_out_of_date_is_a_409(api, new_run):
    run = new_run()
    option = change_option(run)

    stale = api.post(f"runs/{run['id']}/approve", {"option_id": option, "plan_fingerprint": "stale-fingerprint"})
    early = api.post(f"runs/{run['id']}/verdict", {"verdict": "fixed"})
    assert stale.status_code == 409, stale.text
    assert early.status_code == 409, early.text
    assert api.run(run["id"])["state"] == WAITING

    assert api.decline(run).status_code == 204
    again = api.decline(run)
    late = api.approve(run, option)
    assert again.status_code == 409, again.text
    assert late.status_code == 409, late.text
    assert api.run(run["id"])["state"] == "declined"


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


def test_summary_lists_the_toolset_and_whether_the_caller_may_approve_through_it(api, toolset):
    resp = api.get("summary")

    assert resp.status_code == 200, resp.text
    summary = resp.json()
    mine = [c for c in summary["connections"] if c["id"] == toolset["id"]]
    assert [(c["name"], c["can_approve"]) for c in mine] == [(toolset["name"], True)]
    assert isinstance(summary["max_connections"], int)
    assert summary["max_connections"] >= 1
    assert isinstance(summary["has_slack_channel"], bool)


def test_runs_are_listed_filtered_by_state_and_text(api, new_run):
    run = new_run()
    ids = lambda params: [r["id"] for r in api.get("runs", params=params).json()["runs"]]  # noqa: E731

    assert ids({"state": WAITING, "q": run["goal"]}) == [run["id"]]
    assert ids({"state": f"{WAITING},declined", "q": run["goal"]}) == [run["id"]]
    assert ids({"state": "declined", "q": run["goal"]}) == []
    assert ids({"q": unique("no-such-goal")}) == []
    resp = api.get("runs", params={"state": "no_such_state"})
    assert resp.status_code == 400, resp.text


def test_a_run_is_started_only_with_a_goal_and_a_known_connection(api, toolset):
    assert api.post("runs", {"goal": "   ", "connection_ids": [toolset["id"]]}).status_code == 422
    assert api.post("runs", {"goal": "Fix it", "connection_ids": []}).status_code == 400
    assert api.post("runs", {"goal": "Fix it", "connection_ids": [unique("no-such-toolset")]}).status_code == 400
    assert api.post("runs", {"goal": 7}).status_code == 400
    assert api.get("runs", params={"q": "Fix it", "state": "investigating"}).json()["total"] == 0


def test_an_unknown_run_or_incident_is_a_404(api):
    missing = unique("missing")

    assert api.get(f"runs/{missing}").status_code == 404
    assert api.get(f"runs/{missing}/live_stream").status_code == 404
    assert api.get(f"incidents/{missing}").status_code == 404


def test_the_live_stream_sends_the_run_and_then_ends(api, new_run):
    run = new_run()
    assert api.decline(run).status_code == 204
    api.wait_for(run["id"], ("declined",))

    resp = api.get(f"runs/{run['id']}/live_stream", timeout=60)

    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("text/event-stream")
    frames = read_sse_frames(resp)
    assert [name for name, _ in frames] == ["snapshot", "end"], frames
    assert frames[0][1]["id"] == run["id"]
    assert frames[0][1]["state"] == "declined"
    assert frames[1][1]["state"] == "declined"


def test_an_approved_option_runs_its_steps_to_worked_and_the_person_can_confirm_it(api, new_run):
    run = new_run()
    option = change_option(run)
    assert api.post(f"runs/{run['id']}/approve", {"option_id": "Z", "plan_fingerprint": run["plan"]["fingerprint"]}).status_code == 422
    assert api.run(run["id"])["state"] == WAITING

    resp = api.approve(run, option)

    assert resp.status_code == 204, resp.text
    ended = api.wait_for(run["id"], ("worked",))
    assert ended["chosen_option_id"] == option
    assert ended["approved_by"].lower() == ROOT_EMAIL
    assert ended["outcome"]["verdict"] == "worked"
    assert [step["kind"] for step in ended["steps"]] == ["change"]
    assert ended["steps"][0]["state"] != "failed"
    assert ended["steps"][0]["error"] is None
    assert api.post(f"runs/{run['id']}/verdict", {"verdict": "fixed"}).status_code == 204
    assert api.run(run["id"])["person_verdict"] is not None


def test_a_correction_needs_a_note_and_asks_for_a_new_plan(api, new_run):
    run = new_run()
    url = f"runs/{run['id']}/replan"

    assert api.post(url, {"kind": "wrong_fix"}).status_code == 422
    assert api.run(run["id"])["state"] == WAITING

    resp = api.post(url, {"kind": "wrong_fix", "note": "Add replicas instead of previewing."})
    assert resp.status_code == 204, resp.text
    again = wait_until(lambda: (r := api.run(run["id"]))["state"] == WAITING and r["plan"]["fingerprint"] != run["plan"]["fingerprint"] and r, timeout=60, msg="no new plan after the correction")
    assert len(again["plan"]["options"]) == 1
    assert [c["kind"] for c in again["corrections"]] == ["wrong_fix"]


def test_a_connection_the_run_already_has_cannot_be_added_again(api, new_run, toolset):
    run = new_run()

    resp = api.post(f"runs/{run['id']}/add_connection", {"connection_id": toolset["id"]})

    assert resp.status_code == 422, resp.text
    assert api.run(run["id"])["state"] == WAITING


def test_a_saved_autoresolve_is_created_read_changed_run_and_deleted(api, toolset, saved_ids):
    name = unique("ar-api-saved")
    body = {"name": name, "goal": "Keep the checkout error rate down", "connection_ids": [toolset["id"]]}

    resp = api.post("saved", body)
    assert resp.status_code == 201, resp.text
    saved = resp.json()
    saved_ids.append(saved["id"])
    assert (saved["name"], saved["triggers"]) == (name, [])
    assert [c["id"] for c in saved["connections"]] == [toolset["id"]]
    assert api.post("saved", body).status_code == 409

    got = api.get(f"saved/{saved['id']}")
    assert got.status_code == 200, got.text
    assert got.json()["goal"] == body["goal"]
    assert {"kind": "org_admins", "name": "Org admins"} in got.json()["approvers"]
    assert saved["id"] in [s["id"] for s in api.get("saved").json()["autoresolve"]]
    # No AutoResolve starts from this alert, so the filter leaves the person's one out.
    of_alert = api.get("saved", params={"alert_id": "2qJ0Rk1Xh5vBqT2Jd9eM8nV4cWz"})
    assert of_alert.status_code == 200, of_alert.text
    assert of_alert.json()["autoresolve"] == []

    changed = api.put(f"saved/{saved['id']}", {**body, "goal": "Keep the checkout latency down"})
    assert changed.status_code == 200, changed.text
    assert changed.json()["goal"] == "Keep the checkout latency down"
    corrections = api.get(f"saved/{saved['id']}/corrections")
    assert corrections.status_code == 200
    assert (corrections.json()["corrections"], corrections.json()["total"]) == ([], 0)

    started = api.post(f"saved/{saved['id']}/run")
    assert started.status_code == 201, started.text
    run_id = started.json()["run_id"]
    api.started.append(run_id)
    run = api.waiting(run_id)
    assert run["autoresolve"]["id"] == saved["id"]
    assert run["goal"] == "Keep the checkout latency down"
    # Its first run is still waiting for a decision.
    assert api.post(f"saved/{saved['id']}/run").status_code == 409

    assert api.delete(f"saved/{saved['id']}").status_code == 204
    assert api.get(f"saved/{saved['id']}").status_code == 404
    assert api.delete(f"saved/{saved['id']}").status_code == 404


def _person_saved(api, toolset, saved_ids):
    body = {"name": unique("ar-api-saved"), "goal": "Keep the checkout error rate down", "connection_ids": [toolset["id"]]}
    resp = api.post("saved", body)
    assert resp.status_code == 201, resp.text
    saved_ids.append(resp.json()["id"])
    return resp.json(), body


def test_a_saved_autoresolve_is_attached_to_an_alert_paused_resumed_and_removed(api, toolset, saved_ids, alert):
    saved, body = _person_saved(api, toolset, saved_ids)
    link = {"alert_id": alert["id"], "kind": "alert"}

    added = api.post(f"saved/{saved['id']}/triggers", link)
    assert added.status_code == 200, added.text
    [trigger] = added.json()["triggers"]
    assert (trigger["alert_id"], trigger["alert_name"], trigger["kind"]) == (alert["id"], alert["name"], "alert")
    assert (trigger["enabled"], trigger["alert_enabled"], trigger["approved_by"]) == (True, False, ROOT_EMAIL)
    assert trigger["last_run"] is None
    twice = api.post(f"saved/{saved['id']}/triggers", link)
    assert (twice.status_code, twice.json()["reason"]) == (409, "already_linked"), twice.text
    of_alert = api.get("saved", params={"alert_id": alert["id"]}).json()["autoresolve"]
    assert [s["id"] for s in of_alert] == [saved["id"]]

    path = f"saved/{saved['id']}/triggers/{trigger['id']}"
    paused = api.put(path, {"enabled": False})
    assert paused.status_code == 200, paused.text
    assert [(t["enabled"], t["approved_by"]) for t in paused.json()["triggers"]] == [(False, ROOT_EMAIL)]
    resumed = api.put(path, {"enabled": True})
    assert resumed.status_code == 200, resumed.text
    assert [t["enabled"] for t in resumed.json()["triggers"]] == [True]

    # An edit reaches the alert at once: its link stays on, with the approver it had.
    edited = api.put(f"saved/{saved['id']}", {**body, "goal": "Keep the checkout latency down"})
    assert edited.status_code == 200, edited.text
    assert edited.json()["goal"] == "Keep the checkout latency down"
    assert [(t["enabled"], t["approved_by"]) for t in edited.json()["triggers"]] == [(True, ROOT_EMAIL)]
    removed = api.delete(path)
    assert removed.status_code == 200, removed.text
    assert removed.json()["triggers"] == []
    assert api.delete(path).status_code == 404


def test_a_link_to_an_alert_that_is_gone_is_refused_and_an_unknown_link_is_a_404(api, toolset, saved_ids):
    saved, body = _person_saved(api, toolset, saved_ids)
    gone = {"alert_id": "2qJ0Rk1Xh5vBqT2Jd9eM8nV4cWz", "kind": "alert"}

    resp = api.post(f"saved/{saved['id']}/triggers", gone)
    assert resp.status_code == 400, resp.text
    assert (resp.json()["message"], resp.json()["reason"]) == ("The chosen alert no longer exists.", "alert_gone")
    inline = api.post("saved", {**body, "name": unique("ar-api-saved"), "triggers": [gone]})
    assert inline.status_code == 400, inline.text
    too_many = api.post("saved", {**body, "name": unique("ar-api-saved"), "triggers": [gone] * 11})
    assert too_many.status_code == 400, too_many.text
    assert "at most 10 alerts" in too_many.json()["message"]
    assert api.put(f"saved/{saved['id']}/triggers/nope", {"enabled": False}).status_code == 404
    assert api.delete(f"saved/{saved['id']}/triggers/nope").status_code == 404


def test_a_user_who_may_not_update_the_alert_cannot_attach_pause_resume_or_remove_its_link(api, toolset, saved_ids, alert, alert_stranger):
    saved, _ = _person_saved(api, toolset, saved_ids)
    link = {"alert_id": alert["id"], "kind": "alert"}
    stranger = api.as_user(alert_stranger)

    resp = stranger.post(f"saved/{saved['id']}/triggers", link)

    assert resp.status_code == 403, resp.text
    assert (resp.json()["message"], resp.json()["reason"]) == ("You cannot update this alert.", "no_alert_rights")
    assert api.get(f"saved/{saved['id']}").json()["triggers"] == []
    [trigger] = api.post(f"saved/{saved['id']}/triggers", link).json()["triggers"]
    path = f"saved/{saved['id']}/triggers/{trigger['id']}"
    for refused in (stranger.put(path, {"enabled": False}), stranger.put(path, {"enabled": True}), stranger.delete(path)):
        assert refused.status_code == 403, refused.text
        assert refused.json()["message"] == "You cannot update this alert."
    assert [t["enabled"] for t in api.get(f"saved/{saved['id']}").json()["triggers"]] == [True]


def _refusal(resp):
    """A refusal as (status, reason); a 403 the route's own permission check made carries no reason."""
    return resp.status_code, resp.json().get("reason") if resp.status_code == 403 else None


def test_deleting_a_saved_autoresolve_needs_rights_on_its_mcps_and_on_its_alerts(
    api, toolset, saved_ids, alert, alert_stranger, alert_editor
):
    saved, _ = _person_saved(api, toolset, saved_ids)
    path = f"saved/{saved['id']}"
    added = api.post(f"{path}/triggers", {"alert_id": alert["id"], "kind": "alert"})
    assert added.status_code == 200, added.text
    stranger, editor = api.as_user(alert_stranger), api.as_user(alert_editor)

    # OpenFGA tuple writes are not read-your-writes, so each refusal is awaited: the role's grants land one by one.
    no_alert, no_mcp = (403, "no_alert_rights"), (403, "no_mcp_rights")
    wait_until(lambda: _refusal(stranger.delete(path)) == no_alert, timeout=60, msg="no refusal for the alert")
    wait_until(lambda: _refusal(editor.delete(path)) == no_mcp, timeout=60, msg="no refusal for the MCP")

    refused = editor.delete(path)
    assert refused.json()["connection"]["id"] == toolset["id"], refused.text
    assert refused.json()["approvers"], refused.text
    assert [t["alert_id"] for t in api.get(path).json()["triggers"]] == [alert["id"]]
    assert api.delete(path).status_code == 204


def test_a_link_is_resumed_or_removed_only_by_someone_who_may_change_through_its_mcps(
    api, toolset, saved_ids, alert, alert_editor
):
    saved, _ = _person_saved(api, toolset, saved_ids)
    added = api.post(f"saved/{saved['id']}/triggers", {"alert_id": alert["id"], "kind": "alert"})
    assert added.status_code == 200, added.text
    path = f"saved/{saved['id']}/triggers/{added.json()['triggers'][0]['id']}"
    editor = api.as_user(alert_editor)
    # Pausing needs only the alert. OpenFGA tuple writes are not read-your-writes, so the grant is awaited.
    wait_until(lambda: editor.put(path, {"enabled": False}).status_code == 200, timeout=60, msg="the alert grant never reached the user")

    resumed, removed = editor.put(path, {"enabled": True}), editor.delete(path)

    for refused in (resumed, removed):
        assert _refusal(refused) == (403, "no_mcp_rights"), refused.text
        assert refused.json()["connection"]["id"] == toolset["id"]
    [link] = api.get(f"saved/{saved['id']}").json()["triggers"]
    assert (link["enabled"], link["approved_by"]) == (False, ROOT_EMAIL)
    assert link["paused_by"] is not None


def test_a_linked_alert_the_caller_may_not_read_is_kept_but_hidden(api, toolset, saved_ids, alert, alert_stranger):
    saved, _ = _person_saved(api, toolset, saved_ids)
    added = api.post(f"saved/{saved['id']}/triggers", {"alert_id": alert["id"], "kind": "alert"})
    assert added.status_code == 200, added.text
    [mine] = added.json()["triggers"]
    assert (mine["alert_hidden"], mine["alert_name"], mine["alert_enabled"]) == (False, alert["name"], False)
    stranger = api.as_user(alert_stranger)
    path = f"saved/{saved['id']}"
    # OpenFGA tuple writes are not read-your-writes: the module grant is what opens the route.
    wait_until(lambda: stranger.get(path).status_code == 200, timeout=60, msg="the module grant never reached the user")

    [theirs] = stranger.get(path).json()["triggers"]

    assert (theirs["id"], theirs["alert_id"], theirs["kind"], theirs["enabled"]) == (mine["id"], alert["id"], "alert", True)
    assert (theirs["alert_hidden"], theirs["alert_name"], theirs["alert_enabled"], theirs["last_run"]) == (True, None, None, None)


def test_a_user_who_may_not_edit_autoresolve_cannot_attach_one_as_it_is_created(api, toolset, alert, autoresolve_creator):
    creator = api.as_user(autoresolve_creator)
    body = {"name": unique("ar-api-saved"), "goal": "Keep the checkout error rate down", "connection_ids": [toolset["id"]]}
    # OpenFGA tuple writes are not read-your-writes: the module grant is what opens the route.
    wait_until(lambda: creator.get("saved").status_code == 200, timeout=60, msg="the module grant never reached the user")

    resp = creator.post("saved", {**body, "triggers": [{"alert_id": alert["id"], "kind": "alert"}]})

    assert resp.status_code == 403, resp.text
    assert resp.json()["message"] == "Only someone who may edit AutoResolve can attach it to an alert."
    assert resp.json()["reason"] == "cannot_attach"
    assert body["name"] not in [s["name"] for s in api.get("saved").json()["autoresolve"]]


def test_a_paused_link_names_who_paused_it_until_it_is_resumed(api, toolset, saved_ids, alert):
    saved, _ = _person_saved(api, toolset, saved_ids)
    added = api.post(f"saved/{saved['id']}/triggers", {"alert_id": alert["id"], "kind": "alert"})
    assert added.status_code == 200, added.text
    [trigger] = added.json()["triggers"]
    assert (trigger["paused_by"], trigger["paused_at_us"]) == (None, None)
    path = f"saved/{saved['id']}/triggers/{trigger['id']}"

    [paused] = api.put(path, {"enabled": False}).json()["triggers"]

    assert (paused["enabled"], paused["paused_by"]) == (False, ROOT_EMAIL)
    assert abs(paused["paused_at_us"] - _now_us()) < 60 * 1_000_000
    # Switching it off again is not a second pause: the first person and time stay.
    [again] = api.put(path, {"enabled": False}).json()["triggers"]
    assert (again["paused_by"], again["paused_at_us"]) == (ROOT_EMAIL, paused["paused_at_us"])
    [of_alert] = api.get("saved", params={"alert_id": alert["id"]}).json()["autoresolve"]
    assert [t["paused_by"] for t in of_alert["triggers"]] == [ROOT_EMAIL]
    [resumed] = api.put(path, {"enabled": True}).json()["triggers"]
    assert (resumed["enabled"], resumed["paused_by"], resumed["paused_at_us"]) == (True, None, None)


def test_an_approved_link_is_not_resumed_once_its_mcp_was_deleted(api, new_toolset, saved_ids, alert):
    gone = new_toolset()
    saved, _ = _person_saved(api, gone, saved_ids)
    added = api.post(f"saved/{saved['id']}/triggers", {"alert_id": alert["id"], "kind": "alert"})
    assert added.status_code == 200, added.text
    path = f"saved/{saved['id']}/triggers/{added.json()['triggers'][0]['id']}"
    assert api.put(path, {"enabled": False}).status_code == 200
    assert gone["delete"]().status_code == 200

    resumed = api.put(path, {"enabled": True})

    assert resumed.status_code == 400, resumed.text
    assert resumed.json()["reason"] == "invalid_mcps"
    assert gone["name"] in resumed.json()["message"]
    assert [t["enabled"] for t in api.get(f"saved/{saved['id']}").json()["triggers"]] == [False]


def test_an_alert_that_opens_incidents_starts_only_one_autoresolve(api, toolset, saved_ids, new_alert):
    opens_incidents = new_alert(creates_incident=True)
    first, _ = _person_saved(api, toolset, saved_ids)
    second, body = _person_saved(api, toolset, saved_ids)
    link = {"alert_id": opens_incidents["id"], "kind": "alert"}
    added = api.post(f"saved/{first['id']}/triggers", link)
    assert added.status_code == 200, added.text
    [trigger] = added.json()["triggers"]

    attached = api.post(f"saved/{second['id']}/triggers", link)
    inline = api.post("saved", {**body, "name": unique("ar-api-saved"), "triggers": [link]})

    for refused in (attached, inline):
        assert refused.status_code == 409, refused.text
        assert refused.json()["message"] == ONE_AUTOMATIC.format(first["name"])
        assert refused.json()["reason"] == "second_automatic"
    assert api.get(f"saved/{second['id']}").json()["triggers"] == []
    # A paused link starts nothing, so the alert takes another; the first one then cannot be switched back on.
    path = f"saved/{first['id']}/triggers/{trigger['id']}"
    assert api.put(path, {"enabled": False}).status_code == 200
    assert api.post(f"saved/{second['id']}/triggers", link).status_code == 200
    resumed = api.put(path, {"enabled": True})
    assert resumed.status_code == 409, resumed.text
    assert resumed.json()["message"] == ONE_AUTOMATIC.format(second["name"])


def test_a_real_time_alert_cannot_start_an_autoresolve(api, toolset, saved_ids, new_alert):
    real_time = new_alert(is_real_time=True)
    saved, body = _person_saved(api, toolset, saved_ids)
    link = {"alert_id": real_time["id"], "kind": "alert"}

    attached = api.post(f"saved/{saved['id']}/triggers", link)
    inline = api.post("saved", {**body, "name": unique("ar-api-saved"), "triggers": [link]})

    for refused in (attached, inline):
        assert refused.status_code == 400, refused.text
        assert refused.json()["message"] == "A real-time alert cannot start an AutoResolve."
        assert refused.json()["reason"] == "realtime_alert"
    assert api.get(f"saved/{saved['id']}").json()["triggers"] == []


def test_an_alert_edit_that_its_autoresolves_cannot_live_with_is_refused(api, toolset, saved_ids, new_alert):
    alert = new_alert()
    first, _ = _person_saved(api, toolset, saved_ids)
    second, _ = _person_saved(api, toolset, saved_ids)
    link = {"alert_id": alert["id"], "kind": "alert"}
    for saved in (first, second):
        assert api.post(f"saved/{saved['id']}/triggers", link).status_code == 200
    names = f"{first['name']}, {second['name']}"

    real_time = alert["edit"](is_real_time=True)
    opens_incidents = alert["edit"](creates_incident=True)

    assert real_time.status_code == 400, real_time.text
    assert real_time.json()["reason"] == "realtime_alert"
    assert real_time.json()["message"] == REAL_TIME_LINKED.format(names)
    assert opens_incidents.status_code == 409, opens_incidents.text
    assert opens_incidents.json()["reason"] == "second_automatic"
    assert opens_incidents.json()["message"] == TWO_AUTOMATIC.format(names)
    # Neither refused edit was saved, and an edit that switches neither on still is.
    assert alert["edit"](description="Checkout errors").status_code == 200
    stored = alert["read"]()
    assert (stored["is_real_time"], stored["creates_incident"], stored["description"]) == (False, False, "Checkout errors")
    # With one link left the alert may open incidents; a real-time alert takes none.
    [trigger] = api.get(f"saved/{second['id']}").json()["triggers"]
    assert api.delete(f"saved/{second['id']}/triggers/{trigger['id']}").status_code == 200
    assert alert["edit"](creates_incident=True).status_code == 200
    refused = alert["edit"](creates_incident=True, is_real_time=True)
    assert (refused.status_code, refused.json()["message"]) == (400, REAL_TIME_LINKED.format(first["name"]))


# ---------------------------------------------------------------------------
# The firing path
# ---------------------------------------------------------------------------


def _run_started_by_a_firing(api, saved_id):
    """The id of the run a firing started for the saved AutoResolve; teardown declines it if it still waits."""
    runs = wait_until(lambda: api.runs_of(saved_id), timeout=FIRING_TIMEOUT, interval=1, msg=f"no firing started a run of {saved_id}")
    api.started.append(runs[-1]["id"])
    return runs[-1]["id"]


def _replanned(api, run, correction):
    """Sends `correction` on the waiting `run` and returns the run once it waits again, on its new plan."""
    sent = api.post(f"runs/{run['id']}/replan", correction)
    assert sent.status_code == 204, sent.text
    old = run["plan"]["fingerprint"]

    def again():
        new = api.run(run["id"])
        return new if new["state"] == WAITING and new["plan"]["fingerprint"] != old else None

    return wait_until(again, timeout=RUN_TIMEOUT, msg=f"no new plan after the correction on run {run['id']}")


def test_a_firing_starts_a_run_of_a_linked_autoresolve_and_none_of_a_paused_one(api, toolset, saved_ids, new_alert):
    fires = new_alert(fires=True)
    on, body = _person_saved(api, toolset, saved_ids)
    paused, _ = _person_saved(api, toolset, saved_ids)
    link = {"alert_id": fires["id"], "kind": "alert"}
    assert api.post(f"saved/{on['id']}/triggers", link).status_code == 200
    added = api.post(f"saved/{paused['id']}/triggers", link)
    assert added.status_code == 200, added.text
    [off] = added.json()["triggers"]
    assert api.put(f"saved/{paused['id']}/triggers/{off['id']}", {"enabled": False}).status_code == 200

    fires["turn_on"]()
    run = api.waiting(_run_started_by_a_firing(api, on["id"]))

    assert (run["autoresolve"]["id"], run["goal"]) == (on["id"], body["goal"])
    trigger = run["trigger"]
    assert (trigger["kind"], trigger["alert_id"]) == ("alert", fires["id"])
    assert trigger["label"] == f"Started by the alert {fires['name']}"
    # One firing reaches every link of the alert, and the run above has planned since: the paused link started none.
    assert api.runs_of(paused["id"]) == []


def test_a_firing_that_only_retries_a_failed_notification_starts_no_run_and_the_next_real_one_does(
    api, toolset, saved_ids, new_alert, failing_destination
):
    fires = new_alert(fires=True, destinations=[failing_destination])
    saved, _ = _person_saved(api, toolset, saved_ids)
    assert api.post(f"saved/{saved['id']}/triggers", {"alert_id": fires["id"], "kind": "alert"}).status_code == 200

    fires["turn_on"]()
    first = api.waiting(_run_started_by_a_firing(api, saved["id"]))
    # Once it ends, no live run holds the next firing back: only the failed notification does.
    assert api.decline(first).status_code == 204

    # The alert is checked every minute and its notification never lands, so each later firing is a retry.
    deadline = time.time() + RETRY_WATCH_SECS
    while time.time() < deadline:
        assert [run["id"] for run in api.runs_of(saved["id"])] == [first["id"]], "a retry started a run"
        time.sleep(5)

    # With nowhere left to fail, the retry lands; the firing after it is a new one and starts a run.
    assert fires["edit"](destinations=[], enabled=True).status_code == 200
    runs = wait_until(
        lambda: [run["id"] for run in api.runs_of(saved["id"]) if run["id"] != first["id"]],
        timeout=FIRING_TIMEOUT,
        interval=1,
        msg="no run after the notification landed",
    )
    api.started.extend(runs)


def test_a_run_an_alert_starts_without_a_slack_channel_is_approved_on_its_page(api, toolset, saved_ids, new_alert):
    if api.get("summary").json()["has_slack_channel"]:
        skip_or_fail("This org has a Slack channel for approvals: the server must run with Slack approval off.")
    fires = new_alert(fires=True)
    saved, _ = _person_saved(api, toolset, saved_ids)
    idle, _ = _person_saved(api, toolset, saved_ids)
    link = {"alert_id": fires["id"], "kind": "alert"}
    assert api.post(f"saved/{saved['id']}/triggers", link).status_code == 200
    assert api.post(f"saved/{idle['id']}/triggers", {**link, "kind": "incident"}).status_code == 200

    fires["turn_on"]()
    run = api.waiting(_run_started_by_a_firing(api, saved["id"]))
    # One run is enough: a later firing would start the next one once this run ends.
    fires["turn_off"]()

    assert run["can_approve"] is True
    resp = api.approve(run, change_option(run))
    assert resp.status_code == 204, resp.text
    ended = api.wait_for(run["id"], ("worked",))
    assert ended["approved_by"].lower() == ROOT_EMAIL
    # The run is the alert's own: the list narrows to it, and the link shows it as its last run.
    of_alert = api.get("runs", params={"alert_id": fires["id"]}).json()["runs"]
    assert [r["id"] for r in of_alert] == [run["id"]]
    assert api.get("runs", params={"alert_id": "2qJ0Rk1Xh5vBqT2Jd9eM8nV4cWz"}).json()["runs"] == []
    [shown] = api.get(f"saved/{saved['id']}").json()["triggers"]
    last = shown["last_run"]
    assert (last["id"], last["state"], last["created_at_us"]) == (run["id"], "worked", of_alert[0]["created_at_us"])
    assert last["ended_at_us"] >= last["created_at_us"]
    # The other AutoResolve only proposes on this alert's incidents, so the alert started no run of it.
    assert [t["last_run"] for t in api.get(f"saved/{idle['id']}").json()["triggers"]] == [None]


def test_a_correction_remembered_on_an_alerts_run_names_that_alert(api, toolset, saved_ids, new_alert):
    fires = new_alert(fires=True)
    saved, _ = _person_saved(api, toolset, saved_ids)
    assert api.post(f"saved/{saved['id']}/triggers", {"alert_id": fires["id"], "kind": "alert"}).status_code == 200
    fires["turn_on"]()
    by_alert = api.waiting(_run_started_by_a_firing(api, saved["id"]))
    fires["turn_off"]()
    note = {"kind": "wrong_fix", "remember": True}

    by_alert = _replanned(api, by_alert, {**note, "note": "Add replicas instead of restarting."})
    # The alert's run still waits for approval: a person's run of the same AutoResolve starts beside it.
    started = api.post(f"saved/{saved['id']}/run")
    assert started.status_code == 201, started.text
    api.started.append(started.json()["run_id"])
    by_person = _replanned(api, api.waiting(started.json()["run_id"]), {**note, "note": "Check the deploy first."})

    listed = api.get(f"saved/{saved['id']}/corrections").json()
    assert listed["total"] == 2
    by_note = {c["note"]: (c["run_id"], c["alert_id"], c["alert_name"]) for c in listed["corrections"]}
    assert by_note == {
        "Add replicas instead of restarting.": (by_alert["id"], fires["id"], fires["name"]),
        "Check the deploy first.": (by_person["id"], None, None),
    }


def test_a_firing_that_opens_an_incident_starts_its_run_after_the_analysis_with_its_cause(
    api, toolset, saved_ids, new_alert, analysis
):
    cause = f"checkout ran out of memory ({unique('cause')})"
    analysis(cause, hold_secs=ANALYSIS_HOLD_SECS)
    opens_incidents = new_alert(fires=True, creates_incident=True)
    saved, _ = _person_saved(api, toolset, saved_ids)
    link = {"alert_id": opens_incidents["id"], "kind": "alert"}
    assert api.post(f"saved/{saved['id']}/triggers", link).status_code == 200

    opens_incidents["turn_on"]()
    run_id = _run_started_by_a_firing(api, saved["id"])
    held = api.run(run_id)
    run = api.wait_for(run_id, (WAITING,), timeout=ANALYSIS_HOLD_SECS + RUN_TIMEOUT)

    assert held["state"] == "waiting_analysis", f"the run did not wait for the analysis: {held['state']}"
    assert (run["trigger"]["kind"], run["trigger"]["alert_id"]) == ("alert", opens_incidents["id"])
    turns = requests.get(f"{MOCK_URL}/_mock/requests", timeout=10).json()["turns"]
    [plan] = [t for t in turns if t["run_id"] == run_id and t["phase"] == "plan"]
    assert plan["trigger"]["context"]["analysis"]["probable_cause"] == cause


def test_a_run_waiting_for_its_analysis_ends_when_its_alert_is_switched_off(api, toolset, saved_ids, new_alert, analysis):
    analysis("checkout ran out of memory", hold_secs=OVERTAKEN_HOLD_SECS)
    opens_incidents = new_alert(fires=True, creates_incident=True)
    saved, _ = _person_saved(api, toolset, saved_ids)
    link = {"alert_id": opens_incidents["id"], "kind": "alert"}
    assert api.post(f"saved/{saved['id']}/triggers", link).status_code == 200
    opens_incidents["turn_on"]()
    run_id = _run_started_by_a_firing(api, saved["id"])
    held = api.run(run_id)

    opens_incidents["turn_off"]()

    assert held["state"] == "waiting_analysis", f"the run did not wait for the analysis: {held['state']}"
    ended = api.wait_for(run_id, ("failed",), timeout=OVERTAKEN_HOLD_SECS + SWEEP_TIMEOUT)
    assert ended["outcome"]["error"] == "Its alert was switched off before this run started."
    turns = requests.get(f"{MOCK_URL}/_mock/requests", timeout=10).json()["turns"]
    assert [t for t in turns if t["run_id"] == run_id] == [], "the run was ended before any planning turn"


def test_two_alerts_each_start_their_own_run_of_one_autoresolve(api, toolset, saved_ids, new_alert):
    first, second = new_alert(fires=True), new_alert(fires=True)
    saved, _ = _person_saved(api, toolset, saved_ids)
    for alert in (first, second):
        assert api.post(f"saved/{saved['id']}/triggers", {"alert_id": alert["id"], "kind": "alert"}).status_code == 200

    first["turn_on"]()
    second["turn_on"]()

    def both_started():
        runs = api.runs_of(saved["id"])
        return runs if len(runs) >= 2 else None

    runs = wait_until(both_started, timeout=FIRING_TIMEOUT, interval=1, msg="the two alerts did not each start a run")
    api.started.extend(r["id"] for r in runs)
    first["turn_off"]()
    second["turn_off"]()
    # Neither waited for the other to end: both runs are live at once, one per alert.
    assert {r["trigger"]["alert_id"] for r in runs} == {first["id"], second["id"]}
    assert len(runs) == 2, [r["trigger"] for r in runs]
    assert all(api.waiting(r["id"])["state"] == WAITING for r in runs)
    shown = api.get(f"saved/{saved['id']}").json()["triggers"]
    assert {t["alert_id"]: t["last_run"]["id"] for t in shown} == {r["trigger"]["alert_id"]: r["id"] for r in runs}
    # A person's run takes the one place no alert holds; a second person's run is refused.
    by_person = api.post(f"saved/{saved['id']}/run")
    assert by_person.status_code == 201, by_person.text
    api.started.append(by_person.json()["run_id"])
    again = api.post(f"saved/{saved['id']}/run")
    assert (again.status_code, again.json()["reason"]) == (409, "run_in_progress"), again.text


@pytest.mark.parametrize("how", WAIT_ENDED_BY)
def test_a_run_waiting_for_its_analysis_ends_at_once(api, toolset, saved_ids, new_alert, analysis, how):
    analysis("checkout ran out of memory", hold_secs=OVERTAKEN_HOLD_SECS)
    opens_incidents = new_alert(fires=True, creates_incident=True)
    saved, _ = _person_saved(api, toolset, saved_ids)
    added = api.post(f"saved/{saved['id']}/triggers", {"alert_id": opens_incidents["id"], "kind": "alert"})
    assert added.status_code == 200, added.text
    link = f"saved/{saved['id']}/triggers/{added.json()['triggers'][0]['id']}"
    opens_incidents["turn_on"]()
    run_id = _run_started_by_a_firing(api, saved["id"])
    held = api.run(run_id)

    ending = {
        "a person cancels it": lambda: api.post(f"runs/{run_id}/decline"),
        "its link is paused": lambda: api.put(link, {"enabled": False}),
        "its link is removed": lambda: api.delete(link),
    }[how]()

    assert held["state"] == "waiting_analysis", f"the run did not wait for the analysis: {held['state']}"
    assert ending.status_code in (200, 204), ending.text
    state, reason = WAIT_ENDED_BY[how]
    ended = api.run(run_id)
    assert ended["state"] == state, f"{how}: {ended['state']} {ended.get('outcome')}"
    assert ended["outcome"]["error"].lower() == reason.format(who=ROOT_EMAIL).lower()
    if state == "declined":
        assert ended["declined_by"].lower() == ROOT_EMAIL
    turns = requests.get(f"{MOCK_URL}/_mock/requests", timeout=10).json()["turns"]
    assert [t for t in turns if t["run_id"] == run_id] == [], "the run was ended before any planning turn"


def test_a_user_who_may_not_approve_cannot_cancel_a_run_that_waits_for_its_analysis(
    api, toolset, saved_ids, new_alert, analysis, rbac
):
    analysis("checkout ran out of memory", hold_secs=OVERTAKEN_HOLD_SECS)
    opens_incidents = new_alert(fires=True, creates_incident=True)
    saved, _ = _person_saved(api, toolset, saved_ids)
    link = {"alert_id": opens_incidents["id"], "kind": "alert"}
    assert api.post(f"saved/{saved['id']}/triggers", link).status_code == 200
    user = api.as_user(rbac["session"])
    # OpenFGA tuple writes are not read-your-writes: the module grant is what opens the routes.
    wait_until(lambda: user.get("summary").status_code == 200, timeout=60, msg="the module grant never reached the user")
    opens_incidents["turn_on"]()
    run_id = _run_started_by_a_firing(api, saved["id"])

    refused = user.post(f"runs/{run_id}/decline")
    after = api.run(run_id)

    assert refused.status_code == 403, refused.text
    assert {"kind": "org_admins", "name": "Org admins"} in refused.json()["approvers"]
    assert after["state"] == "waiting_analysis", f"a refused cancel ended the run: {after['state']}"


# ---------------------------------------------------------------------------
# On demand: a person starts a run on an alert or an incident
# ---------------------------------------------------------------------------


def _told(run_id):
    """What the agent was told started the run, on its planning turn."""
    turns = requests.get(f"{MOCK_URL}/_mock/requests", timeout=10).json()["turns"]
    [plan] = [t for t in turns if t["run_id"] == run_id and t["phase"] == "plan"]
    return plan["trigger"]


def _started(api, resp):
    """The id of the run `resp` started; teardown declines it if it still waits."""
    assert resp.status_code == 201, resp.text
    api.started.append(resp.json()["run_id"])
    return resp.json()["run_id"]


def _runs_on(api, **subject):
    resp = api.get("runs", params=subject)
    assert resp.status_code == 200, resp.text
    return [r["id"] for r in resp.json()["runs"]]


def test_a_person_starts_a_run_on_an_alert_and_the_alert_lists_it(api, toolset, alert, new_alert):
    other = new_alert()
    body = {"goal": f"Find why the alert fired {unique('g')}", "connection_ids": [toolset["id"]]}

    run_id = _started(api, api.post("runs", {**body, "alert_id": alert["id"]}))
    run = api.waiting(run_id)

    assert (run["trigger"]["kind"], run["trigger"]["alert_id"]) == ("person", alert["id"])
    told = _told(run_id)
    context = told["context"]
    assert (told["kind"], context["subject_type"], context["subject_id"]) == ("person", "alert", alert["id"])
    assert (context["alert_name"], context["condition"]["period_minutes"]) == (alert["name"], 10)
    # No firing started it, so the agent is told no fire time.
    assert context["fired_at_us"] is None
    assert _runs_on(api, alert_id=alert["id"]) == [run_id]
    assert _runs_on(api, alert_id=other["id"]) == []


def test_a_run_on_an_alert_needs_one_subject_and_an_alert_the_caller_may_read(
    api, toolset, alert, alert_stranger, alert_reader
):
    body = {"goal": "Fix it", "connection_ids": [toolset["id"]]}
    stranger = api.as_user(alert_stranger)
    reader = api.as_user(alert_reader)
    # OpenFGA tuple writes are not read-your-writes: the module grant is what opens the routes.
    for user in (stranger, reader):
        wait_until(lambda: user.get("summary").status_code == 200, timeout=60, msg="the module grant never reached the user")

    both = api.post("runs", {**body, "alert_id": alert["id"], "incident_id": unique("incident")})
    gone = api.post("runs", {**body, "alert_id": "2qJ0Rk1Xh5vBqT2Jd9eM8nV4cWz"})
    hidden = stranger.post("runs", {**body, "alert_id": alert["id"]})

    assert (both.status_code, both.json()["message"]) == (400, "Choose an alert or an incident, not both.")
    assert (gone.status_code, gone.json()["message"]) == (404, "Alert not found.")
    # A hidden alert is refused as a missing one, so the answer does not tell them apart.
    assert (hidden.status_code, hidden.json()["message"]) == (404, "Alert not found.")
    assert _runs_on(api, alert_id=alert["id"]) == []
    # Read is enough: the reader may not update the alert, and still starts a run on it.
    run_id = _started(reader, reader.post("runs", {**body, "alert_id": alert["id"]}))
    assert _runs_on(api, alert_id=alert["id"]) == [run_id]


def test_run_now_on_an_alert_holds_the_autoresolve_on_that_alert_only(api, toolset, saved_ids, alert, new_alert):
    saved, _ = _person_saved(api, toolset, saved_ids)
    other = new_alert()

    first = _started(api, api.post(f"saved/{saved['id']}/run", {"alert_id": alert["id"]}))
    again = api.post(f"saved/{saved['id']}/run", {"alert_id": alert["id"]})
    elsewhere = _started(api, api.post(f"saved/{saved['id']}/run", {"alert_id": other["id"]}))
    run = api.waiting(first)

    assert (again.status_code, again.json()["reason"]) == (409, "run_in_progress")
    assert (run["trigger"]["kind"], run["trigger"]["alert_id"]) == ("person", alert["id"])
    assert (run["autoresolve"]["id"], _told(first)["context"]["alert_name"]) == (saved["id"], alert["name"])
    assert _runs_on(api, alert_id=alert["id"]) == [first]
    assert _runs_on(api, alert_id=other["id"]) == [elsewhere]
    # The link row's last run is the last run on that alert, whoever started it.
    link = {"alert_id": alert["id"], "kind": "alert"}
    [trigger] = api.post(f"saved/{saved['id']}/triggers", link).json()["triggers"]
    assert trigger["last_run"]["id"] == first


def test_a_person_starts_a_run_on_an_incident_from_its_finished_analysis(api, root, base, toolset, new_alert, analysis):
    cause = f"checkout ran out of memory ({unique('cause')})"
    analysis(cause, hold_secs=ANALYSIS_HOLD_SECS)
    opens_incidents = new_alert(fires=True, creates_incident=True)

    def incident():
        listed = root.get(f"{base}api/v2/{ORG_ID}/alerts/incidents?limit=1000").json().get("incidents") or []
        mine = [i for i in listed if any(g.get("alert_id") == opens_incidents["id"] for g in i.get("alert_groups") or [])]
        return mine[0]["id"] if mine else None

    def view():
        resp = api.get(f"incidents/{incident_id}")
        assert resp.status_code == 200, resp.text
        return resp.json()

    opens_incidents["turn_on"]()
    incident_id = wait_until(incident, timeout=FIRING_TIMEOUT, interval=1, msg="the firing opened no incident")
    held = view()
    analysed = wait_until(
        lambda: (v := view())["prior_analysis"] and v, timeout=ANALYSIS_HOLD_SECS + RUN_TIMEOUT, msg="the analysis never completed"
    )
    body = {"goal": analysed["suggested_goal"], "connection_ids": [toolset["id"]], "incident_id": incident_id}
    run_id = _started(api, api.post("runs", body))
    api.waiting(run_id)

    assert (held["prior_analysis"], held["suggested_goal"]) == (False, None), "the analysis ended before it was read"
    assert analysed["suggested_goal"] == cause
    told = _told(run_id)["context"]
    assert (told["subject_type"], told["incident_id"]) == ("incident", incident_id)
    assert (told["analysis"]["probable_cause"], cause in told["analysis"]["report"]) == (cause, True)
    assert _runs_on(api, incident_id=incident_id) == [run_id]


def test_the_routes_o2_ai_reports_through_refuse_a_person(api, new_run):
    run = new_run()
    step = unique("step")
    routes = {
        "plan": {"options": []},
        "outcome": {"verdict": "worked", "explanation": "x"},
        "consume": {"connection": "x", "tool": "x", "arguments": {}, "upstream_url": "", "tool_def_hash": ""},
        f"steps/{step}/result": {"ok": True, "unknown": False, "result": None, "error": None},
    }

    for path, payload in routes.items():
        resp = api.post(f"runs/{run['id']}/{path}", payload)
        assert resp.status_code == 403, f"{path}: {resp.status_code} {resp.text[:200]}"
    assert api.run(run["id"])["state"] == WAITING
