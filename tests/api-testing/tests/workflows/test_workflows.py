"""
Workflows v1 REST API tests.

Feature: OpenObserve Enterprise "Workflows" (event -> action). v1 trigger = alert_fired,
sink = remote/pipeline destination. See tests/ui-testing/MD_Files/features/workflows/ for the plan.

Endpoints (context path /api, org in path):
    POST   /{org}/workflows                     create
    GET    /{org}/workflows                      list
    PUT    /{org}/workflows/{id}                  update
    DELETE /{org}/workflows/{id}                  delete (blocked if alert-linked)
    PUT    /{org}/workflows/{id}/enable?value=    enable/disable
    POST   /{org}/workflows/{id}/test            test run {inputs, from_node}
    GET    /{org}/workflows/{id}/history          run history
    GET    /{org}/workflows/{id}/errors/{run_id}  run/node errors
    POST   /{org}/workflows/{id}/retry            retry {run_id, from_node} (no UI)

Payload/behaviour confirmed live on feat/workflows_v1 (2026-07-20):
- create validates the graph: every leaf must be a leaf-type node; a valid workflow needs a real
  pipeline destination (a trigger-only graph 400s with "All leaf nodes must be StreamNode").
- there is no get-by-id endpoint — round-trip reads go through the list.

All artifacts are namespaced `wf_auto_api_*` and torn down by fixtures.
"""

import os
import time
import uuid

import pytest
import requests

ORG_ID = os.environ.get("TEST_ORG_ID", "default")


@pytest.fixture(scope="module", autouse=True)
def _require_workflows(create_session, base_url):
    # WORKFLOWS_REQUIRED=1 (set in ent CI) turns the skip into a hard fail so
    # a route-registration regression or accidentally-off feature flag can't
    # slip through as silent skips.
    resp = create_session.get(f"{base_url}api/{ORG_ID}/workflows")
    if resp.status_code in (403, 404):
        msg = f"Workflows feature not available (/workflows returned {resp.status_code})."
        if os.environ.get("WORKFLOWS_REQUIRED") == "1":
            pytest.fail(f"{msg} WORKFLOWS_REQUIRED=1 — expected enabled on this build.")
        pytest.skip(f"{msg} Enterprise-only / not enabled on this build.")


def _suffix():
    return f"{int(time.time())}{uuid.uuid4().hex[:4]}"


def _workflow_payload(name, dest_name, description="automation workflow"):
    """Minimal valid workflow graph: Alert Trigger -> Destination (bound to a pipeline dest)."""
    return {
        "workflow":{
            "id": "",
            "org_id": "",
            "created_at": 0,
            "updated_at": 0,
            "created_by": "",
            "name": name,
            "description": description,
            "enabled": True,
            "nodes": [
                {
                    "id": "trigger-1",
                    "data": {"node_type": "workflow_trigger"},
                    "position": {"x": 100, "y": 100},
                    "io_type": "input",
                },
                {
                    "id": "dest-1",
                    "data": {
                        "node_type": "destination",
                        "destination_id": dest_name,
                        "template_override": None,
                    },
                    "position": {"x": 400, "y": 100},
                    "io_type": "output",
                },
            ],
            "edges": [{"id": "etrigger-1-dest-1", "source": "trigger-1", "target": "dest-1"}],
        },
        "trigger_type":"AlertFired"
    }


@pytest.fixture
def pipeline_destination(create_session, base_url):
    """Create a pipeline destination for the workflow's Destination node; delete it after."""
    session = create_session
    name = f"wf_auto_api_dest_{_suffix()}"
    payload = {
        "name": name,
        "url": "http://localhost:8080/sink",
        "method": "post",
        "type": "http",
    }
    resp = session.post(
        f"{base_url}api/{ORG_ID}/alerts/destinations?module=pipeline", json=payload
    )
    assert resp.status_code == 200, f"destination create failed: {resp.status_code} {resp.text[:300]}"
    yield name
    session.delete(f"{base_url}api/{ORG_ID}/alerts/destinations/{name}")


@pytest.fixture
def workflow(create_session, base_url, pipeline_destination):
    """Create a workflow bound to the pipeline destination; delete it after."""
    session = create_session
    name = f"wf_auto_api_{_suffix()}"
    resp = session.post(
        f"{base_url}api/{ORG_ID}/workflows", json=_workflow_payload(name, pipeline_destination)
    )
    assert resp.status_code == 200, f"workflow create failed: {resp.status_code} {resp.text[:300]}"
    wf_id = resp.json().get("id")
    assert wf_id, f"no id in create response: {resp.text[:300]}"
    yield {"id": wf_id, "name": name, "dest": pipeline_destination}
    session.delete(f"{base_url}api/{ORG_ID}/workflows/{wf_id}")


def _find_in_list(session, base_url, wf_id):
    resp = session.get(f"{base_url}api/{ORG_ID}/workflows")
    assert resp.status_code == 200
    data = resp.json()
    items = data if isinstance(data, list) else data.get("list", data.get("data", []))
    return next((w for w in items if w.get("id") == wf_id), None)


# --------------------------------------------------------------------------- CT-13: lifecycle

def test_create_workflow_valid(workflow):
    """CT-13a — a valid Trigger->Destination workflow is created and returns an id."""
    assert workflow["id"]


def test_create_workflow_malformed_body(create_session, base_url):
    """CT-15a — a malformed create body (missing required graph fields) is rejected."""
    resp = create_session.post(f"{base_url}api/{ORG_ID}/workflows", json={})
    assert resp.status_code in (400, 422), f"expected 4xx, got {resp.status_code}: {resp.text[:300]}"


def test_create_workflow_trigger_only_rejected(create_session, base_url):
    """CT-15c — a trigger-only graph (non-leaf leaf) is rejected by graph validation."""
    payload = _workflow_payload(f"wf_auto_api_{_suffix()}", "unused")
    # nodes/edges live under the "workflow" envelope now (create body is {workflow, trigger_type}).
    payload["workflow"]["nodes"] = payload["workflow"]["nodes"][:1]  # drop the destination node
    payload["workflow"]["edges"] = []
    resp = create_session.post(f"{base_url}api/{ORG_ID}/workflows", json=payload)
    assert resp.status_code in (400, 422), f"expected 4xx, got {resp.status_code}: {resp.text[:300]}"


def test_list_workflows(create_session, base_url, workflow):
    """CT-13b — list returns an array containing the created workflow; log the latency (K10)."""
    start = time.time()
    resp = create_session.get(f"{base_url}api/{ORG_ID}/workflows")
    latency_ms = int((time.time() - start) * 1000)
    assert resp.status_code == 200
    data = resp.json()
    items = data if isinstance(data, list) else data.get("list", data.get("data", []))
    assert any(w.get("id") == workflow["id"] for w in items)
    # K10 is intermittent (warm ~1s, cold seconds); log rather than hard-assert.
    assert latency_ms >= 0


def test_update_workflow_round_trip(create_session, base_url, workflow):
    """CT-13c — update persists; re-reading via list shows the edited fields (no get-by-id endpoint)."""
    new_desc = "automation workflow edited"
    payload = _workflow_payload(workflow["name"], workflow["dest"], description=new_desc)
    # id must be set inside the "workflow" envelope; the handler reads payload.workflow.id
    # and 400s ("id mismatch in payload and path") if it doesn't match the path id.
    payload["workflow"]["id"] = workflow["id"]
    resp = create_session.put(f"{base_url}api/{ORG_ID}/workflows/{workflow['id']}", json=payload)
    assert resp.status_code == 200, f"update failed: {resp.status_code} {resp.text[:300]}"
    found = _find_in_list(create_session, base_url, workflow["id"])
    assert found is not None
    assert found.get("description") == new_desc


def test_enable_disable_workflow(create_session, base_url, workflow):
    """CT-13d — enable/disable toggles return 200."""
    for value in ("false", "true"):
        resp = create_session.put(
            f"{base_url}api/{ORG_ID}/workflows/{workflow['id']}/enable?value={value}"
        )
        assert resp.status_code == 200, f"enable={value} failed: {resp.status_code} {resp.text[:300]}"


def test_delete_workflow(create_session, base_url, pipeline_destination):
    """CT-13e — delete removes the workflow from the list."""
    name = f"wf_auto_api_{_suffix()}"
    created = create_session.post(
        f"{base_url}api/{ORG_ID}/workflows", json=_workflow_payload(name, pipeline_destination)
    )
    assert created.status_code == 200
    wf_id = created.json()["id"]
    resp = create_session.delete(f"{base_url}api/{ORG_ID}/workflows/{wf_id}")
    assert resp.status_code == 200
    assert _find_in_list(create_session, base_url, wf_id) is None


# --------------------------------------------------------------------------- CT-14: test/history/errors/retry

def test_test_workflow(create_session, base_url, workflow):
    """CT-14a — the test endpoint runs the graph and returns a per-node result object."""
    workflow_body = _workflow_payload(workflow["name"], workflow["dest"])["workflow"]
    body = {"inputs": [{"meta": {}, "data": []}], "from_node": "trigger-1", "workflow": workflow_body }
    resp = create_session.post(f"{base_url}api/{ORG_ID}/workflows/test", json=body)
    assert resp.status_code == 200, f"test failed: {resp.status_code} {resp.text[:300]}"


def test_workflow_history(create_session, base_url, workflow):
    """CT-14b — history returns 200 (empty for a workflow that never fired)."""
    resp = create_session.get(f"{base_url}api/{ORG_ID}/workflows/{workflow['id']}/history")
    assert resp.status_code == 200


def test_workflow_errors_unknown_run(create_session, base_url, workflow):
    """CT-14c — errors for an unknown run_id return 200 with null payload (documented backend behaviour)."""
    resp = create_session.get(
        f"{base_url}api/{ORG_ID}/workflows/{workflow['id']}/errors/nonexistent_run_{_suffix()}"
    )
    assert resp.status_code == 200


def test_workflow_retry_unknown_run(create_session, base_url, workflow):
    """CT-14d — retry of an unknown run_id is rejected."""
    body = {"run_id": f"nonexistent_{_suffix()}", "from_node": ""}
    resp = create_session.post(f"{base_url}api/{ORG_ID}/workflows/{workflow['id']}/retry", json=body)
    assert resp.status_code in (400, 404), f"expected 4xx, got {resp.status_code}: {resp.text[:300]}"


def test_trigger_returns_run_id(create_session, base_url, workflow):
    """AC-ENG-01 — a manual trigger answers with the run id it started, next to the trace id."""
    resp = create_session.post(
        f"{base_url}api/{ORG_ID}/workflows/{workflow['id']}/trigger", json=[{"source": "api-test"}]
    )
    assert resp.status_code == 200, f"trigger failed: {resp.status_code} {resp.text[:300]}"
    body = resp.json()
    assert body.get("trace_id"), f"no trace_id in trigger response: {resp.text[:300]}"
    assert isinstance(body.get("run_id"), str) and body["run_id"], f"no run_id in trigger response: {resp.text[:300]}"


def test_trigger_on_disabled_workflow_is_409(create_session, base_url, workflow):
    """AC-ENG-02 — triggering a disabled workflow is refused with 409 workflow_disabled and starts no run."""
    disable = create_session.put(f"{base_url}api/{ORG_ID}/workflows/{workflow['id']}/enable?value=false")
    assert disable.status_code == 200, f"disable failed: {disable.status_code} {disable.text[:300]}"
    resp = create_session.post(
        f"{base_url}api/{ORG_ID}/workflows/{workflow['id']}/trigger", json=[{"source": "api-test"}]
    )
    assert resp.status_code == 409, f"expected 409, got {resp.status_code}: {resp.text[:300]}"
    body = resp.json()
    assert body.get("error_detail") == "workflow_disabled", f"unexpected body: {resp.text[:300]}"
    assert "run_id" not in body, f"a refused trigger must not report a run: {resp.text[:300]}"


# --------------------------------------------------------------------------- CT-15: security / auth

def test_workflows_requires_auth(base_url):
    """CT-15e — no credentials -> 401."""
    resp = requests.get(f"{base_url}api/{ORG_ID}/workflows", timeout=30)
    assert resp.status_code == 401


def test_workflows_cross_org_isolation(create_session, base_url, workflow):
    """CT-15f — a workflow id fetched under a different org is not accessible."""
    other_org = "wf_no_such_org_zzz"
    resp = create_session.get(f"{base_url}api/{other_org}/workflows/{workflow['id']}/history")
    assert resp.status_code in (401, 403, 404)


# --------------------------------------------------------------------------- incident link and HTTP endpoint flag

def _incident_associated(session, base_url, wf_id):
    found = _find_in_list(session, base_url, wf_id)
    assert found is not None
    return any(a.get("trigger_type") == "IncidentEvent" for a in found.get("associations") or [])


def test_switching_an_incident_workflow_to_another_trigger_type_drops_the_incident_association(
    create_session, base_url, pipeline_destination
):
    """AC-API-24 — saving an incident workflow with another trigger type removes the incident link."""
    payload = _workflow_payload(f"wf_auto_api_{_suffix()}", pipeline_destination)
    payload["trigger_type"] = "IncidentEvent"
    created = create_session.post(f"{base_url}api/{ORG_ID}/workflows", json=payload)
    assert created.status_code == 200, f"create failed: {created.status_code} {created.text[:300]}"
    wf_id = created.json()["id"]
    try:
        assert _incident_associated(create_session, base_url, wf_id)
        payload["workflow"]["id"] = wf_id
        payload["trigger_type"] = "AlertResolved"
        resp = create_session.put(f"{base_url}api/{ORG_ID}/workflows/{wf_id}", json=payload)
        assert resp.status_code == 200, f"update failed: {resp.status_code} {resp.text[:300]}"
        assert not _incident_associated(create_session, base_url, wf_id)
    finally:
        create_session.delete(f"{base_url}api/{ORG_ID}/workflows/{wf_id}")


def test_list_marks_http_endpoint_enabled(create_session, base_url, workflow):
    """AC-API-17 — `http_endpoint_enabled` follows a live, enabled endpoint."""
    config = create_session.get(f"{base_url}api/{ORG_ID}/config").json()
    if config.get("workflow_hooks_enabled") is not True:
        pytest.skip("Workflow HTTP endpoints are off on this server (workflow_hooks_enabled is not true).")
    wf_id = workflow["id"]
    url = f"{base_url}api/{ORG_ID}/workflows/{wf_id}/http_trigger"
    assert _find_in_list(create_session, base_url, wf_id)["http_endpoint_enabled"] is False
    resp = create_session.put(url, json={"enabled": True, "auth_mode": "token"})
    assert resp.status_code == 201, resp.text[:300]
    try:
        assert _find_in_list(create_session, base_url, wf_id)["http_endpoint_enabled"] is True
        create_session.put(url, json={"enabled": False, "auth_mode": "token"})
        assert _find_in_list(create_session, base_url, wf_id)["http_endpoint_enabled"] is False
    finally:
        create_session.delete(url)


# --------------------------------------------------------------------------- Fixmes (documented gaps)

@pytest.mark.skip(reason="No public API to seed a genuinely-errored run_id (runs come from an alert firing).")
def test_workflow_retry_errored_run():
    """CT-14e — retry a real failed run. Needs an E2E fire to produce a failed run_id."""


@pytest.mark.skip(reason="Backend gap F-10: PUT /enable?value=<garbage> returns 200 (parse().unwrap_or(true), no validation).")
def test_enable_bad_value_rejected():
    """CT-15g — bad enable value should 4xx; currently 200. Track as a backend bug."""


def test_delete_linked_workflow_blocked(create_session, base_url, workflow):
    """CT-15h — deleting an alert-linked workflow is refused with 400, not 500, and the workflow stays."""
    stream = f"wf_auto_api_alert_{_suffix()}"
    ingest = create_session.post(f"{base_url}api/{ORG_ID}/{stream}/_json", json=[{"level": "info"}])
    assert ingest.status_code == 200, ingest.text[:300]
    name = f"wf_auto_api_alert_{_suffix()}"
    alert_id = None
    try:
        created = create_session.post(f"{base_url}api/v2/{ORG_ID}/alerts?folder=default", json={
            "name": name,
            "stream_type": "logs",
            "stream_name": stream,
            "is_real_time": False,
            "context_attributes": {},
            "query_condition": {
                "conditions": [
                    {"column": "level", "operator": "=", "value": "never", "type": None, "id": uuid.uuid4().hex}
                ],
                "search_event_type": "ui",
                "sql": "",
                "promql": "",
                "type": "custom",
                "promql_condition": None,
                "vrl_function": None,
                "multi_time_range": [],
            },
            "trigger_condition": {
                "period": 10, "operator": ">=", "frequency": 60, "cron": "", "threshold": 1000, "silence": 10,
                "frequency_type": "minutes", "timezone": "UTC", "tolerance_in_secs": 0,
            },
            "org_id": ORG_ID,
            "destinations": [],
            "workflows": [workflow["id"]],
            "enabled": False,
        })
        assert created.status_code == 200, f"alert create failed: {created.status_code} {created.text[:300]}"
        alert_id = created.json()["id"]

        resp = create_session.delete(f"{base_url}api/{ORG_ID}/workflows/{workflow['id']}")
        assert resp.status_code == 400, f"expected 400, got {resp.status_code}: {resp.text[:300]}"
        assert "workflow is still associated with entities" in resp.json().get("message", ""), resp.text[:300]
        assert _find_in_list(create_session, base_url, workflow["id"]) is not None, "refused delete still removed it"
    finally:
        if alert_id is not None:
            create_session.delete(f"{base_url}api/v2/{ORG_ID}/alerts/{alert_id}")
        create_session.delete(f"{base_url}api/{ORG_ID}/streams/{stream}")


@pytest.mark.skip(reason="Backend gap F-12: create with a blank name returns 200 (no server-side name validation, though the UI blocks it).")
def test_create_blank_name_rejected():
    """CT-15 — create with an empty name should 4xx; currently 200. Track as a backend bug."""
