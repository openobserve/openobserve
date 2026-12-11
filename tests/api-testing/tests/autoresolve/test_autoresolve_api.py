"""
AutoResolve REST API (/api/v2/{org}/autoresolve/*): the routes and the ways a run ends.

ENTERPRISE ONLY. The agent is helpers/autoresolve_agent_mock.py, a script instead of a model, so every run is
deterministic: it plans two options (a dry run, a change), runs the approved steps and reports `worked`.
`[af-step:fail]` in the goal fails the first step, `[af-verdict:worse]` reports `worse`.

- End states: Decline, Lapsed (needs O2_AUTORESOLVE_APPROVAL_WAIT_MINUTES=1 on the server), Step failed, Worse.
- A refused decision answers 403 with the people who may decide (`approvers`), or 409 when it is out of date.
- The routes o2-ai reports through refuse a person, whatever the person's rights.
- A link to an alert needs the Slack channel triggered runs ask in: the `slack_channel` fixture chooses it on helpers/slack_mock.py.

All artifacts are namespaced `ar-api-*`; toolsets, saved AutoResolves, users and roles are deleted on teardown, and a run
still waiting for approval is declined.
"""

import os
import time

from helpers.autoresolve_agent_mock import STEP_FAILURE
from support.sse import read_sse_frames
from support.wait import wait_until

from .conftest import WAITING, change_option, skip_or_fail, unique

ROOT_EMAIL = os.environ.get("ZO_ROOT_USER_EMAIL", "").lower()
# The server's sweep job runs every 30 s; a lapsed run is found by the next sweep after its deadline.
LAPSE_TIMEOUT = 150
MAX_DEADLINE_AHEAD_US = 2 * 60 * 1_000_000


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
    assert (run["autoresolve"]["id"], run["autoresolve"]["version_n"]) == (saved["id"], 2)
    assert run["goal"] == "Keep the checkout latency down"
    # Its first run is still waiting for a decision.
    assert api.post(f"saved/{saved['id']}/run").status_code == 409

    assert api.delete(f"saved/{saved['id']}").status_code == 204
    assert api.get(f"saved/{saved['id']}").status_code == 404
    assert api.delete(f"saved/{saved['id']}").status_code == 404


def test_a_changed_goal_makes_a_version_and_a_changed_name_does_not(api, toolset, saved_ids, alert):
    saved, body = _person_saved(api, toolset, saved_ids)
    path = f"saved/{saved['id']}"
    assert saved["version_n"] == 1

    renamed = api.put(path, {**body, "name": unique("ar-api-saved")})
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["version_n"] == 1
    changed = api.put(path, {**body, "goal": "Keep the checkout latency down"})
    assert changed.status_code == 200, changed.text
    assert changed.json()["version_n"] == 2

    versions = api.get(f"{path}/versions")
    assert versions.status_code == 200, versions.text
    assert [(v["n"], v["saved_by"], v["alerts"], v["last_move"]) for v in versions.json()] == [
        (2, ROOT_EMAIL, 0, None),
        (1, ROOT_EMAIL, 0, None),
    ]
    first = api.get(f"{path}/versions/1")
    assert first.status_code == 200, first.text
    assert (first.json()["n"], first.json()["goal"]) == (1, body["goal"])
    assert [c["id"] for c in first.json()["connections"]] == [toolset["id"]]
    missing = api.get(f"{path}/versions/9")
    assert missing.status_code == 404, missing.text
    assert missing.json()["message"] == "Version not found."

    # It does not start from this alert, so the whole save is refused and no version is made.
    stray = api.put(path, {**body, "goal": "A third goal", "also_move_alert_ids": [alert["id"]]})
    assert stray.status_code == 400, stray.text
    assert api.get(path).json()["version_n"] == 2


def _person_saved(api, toolset, saved_ids):
    body = {"name": unique("ar-api-saved"), "goal": "Keep the checkout error rate down", "connection_ids": [toolset["id"]]}
    resp = api.post("saved", body)
    assert resp.status_code == 201, resp.text
    saved_ids.append(resp.json()["id"])
    return resp.json(), body


def test_a_saved_autoresolve_is_attached_to_an_alert_paused_resumed_and_removed(api, toolset, saved_ids, alert, slack_channel):
    saved, body = _person_saved(api, toolset, saved_ids)
    link = {"alert_id": alert["id"], "kind": "alert"}

    added = api.post(f"saved/{saved['id']}/triggers", link)
    assert added.status_code == 200, added.text
    [trigger] = added.json()["triggers"]
    assert (trigger["alert_id"], trigger["alert_name"], trigger["kind"]) == (alert["id"], alert["name"], "alert")
    assert (trigger["enabled"], trigger["alert_enabled"], trigger["approved_by"]) == (True, False, ROOT_EMAIL)
    assert api.post(f"saved/{saved['id']}/triggers", link).status_code == 409
    of_alert = api.get("saved", params={"alert_id": alert["id"]}).json()["autoresolve"]
    assert [s["id"] for s in of_alert] == [saved["id"]]

    path = f"saved/{saved['id']}/triggers/{trigger['id']}"
    paused = api.put(path, {"enabled": False})
    assert paused.status_code == 200, paused.text
    assert [(t["enabled"], t["approved_by"]) for t in paused.json()["triggers"]] == [(False, ROOT_EMAIL)]
    resumed = api.put(path, {"enabled": True})
    assert resumed.status_code == 200, resumed.text
    assert [t["enabled"] for t in resumed.json()["triggers"]] == [True]

    # A save leaves the alert on the version it runs; a person moves it, forward or back.
    assert trigger["version_n"] == 1
    edited = api.put(f"saved/{saved['id']}", {**body, "goal": "Keep the checkout latency down"})
    assert edited.status_code == 200, edited.text
    assert [(edited.json()["version_n"], t["version_n"]) for t in edited.json()["triggers"]] == [(2, 1)]
    # Run now from the alert's row runs the version that alert is on, not the latest.
    started = api.post(f"saved/{saved['id']}/run", {"trigger_id": trigger["id"]})
    assert started.status_code == 201, started.text
    api.started.append(started.json()["run_id"])
    run = api.waiting(started.json()["run_id"])
    assert (run["goal"], run["autoresolve"]["version_n"]) == (body["goal"], 1)
    assert api.decline(run).status_code == 204
    assert api.post(f"saved/{saved['id']}/run", {"trigger_id": "nope"}).status_code == 404
    moved = api.put(path, {"version_n": 2})
    assert moved.status_code == 200, moved.text
    assert [(t["version_n"], t["version_moved_by"]) for t in moved.json()["triggers"]] == [(2, ROOT_EMAIL)]
    assert [v["alerts"] for v in api.get(f"saved/{saved['id']}/versions").json()] == [1, 0]
    assert api.put(path, {"version_n": 1}).status_code == 200
    assert api.put(path, {"version_n": 9}).status_code == 404
    assert api.put(path, {"enabled": True, "version_n": 2}).status_code == 400
    assert api.put(path, {}).status_code == 400
    removed = api.delete(path)
    assert removed.status_code == 200, removed.text
    assert removed.json()["triggers"] == []
    assert api.delete(path).status_code == 404


def test_a_link_to_an_alert_that_is_gone_is_refused_and_an_unknown_link_is_a_404(api, toolset, saved_ids):
    saved, body = _person_saved(api, toolset, saved_ids)
    gone = {"alert_id": "2qJ0Rk1Xh5vBqT2Jd9eM8nV4cWz", "kind": "alert"}

    resp = api.post(f"saved/{saved['id']}/triggers", gone)
    assert resp.status_code == 400, resp.text
    assert resp.json()["message"] == "The chosen alert no longer exists."
    inline = api.post("saved", {**body, "name": unique("ar-api-saved"), "triggers": [gone]})
    assert inline.status_code == 400, inline.text
    assert api.put(f"saved/{saved['id']}/triggers/nope", {"enabled": False}).status_code == 404
    assert api.delete(f"saved/{saved['id']}/triggers/nope").status_code == 404


def test_a_user_who_may_not_update_the_alert_cannot_attach_to_it(api, toolset, saved_ids, alert, alert_stranger):
    saved, _ = _person_saved(api, toolset, saved_ids)

    resp = api.as_user(alert_stranger).post(f"saved/{saved['id']}/triggers", {"alert_id": alert["id"], "kind": "alert"})

    assert resp.status_code == 403, resp.text
    assert resp.json()["message"] == "You cannot update this alert."
    assert api.get(f"saved/{saved['id']}").json()["triggers"] == []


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
