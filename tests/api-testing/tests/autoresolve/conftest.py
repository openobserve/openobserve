"""Fixtures of the AutoResolve API suite: the enterprise gate, the scripted agent, MCP toolsets, runs and RBAC users.

ENTERPRISE ONLY, with O2_AUTORESOLVE_ENABLED, a master key and O2_AI_INTERNAL_SECRET on the server, and
helpers/autoresolve_agent_mock.py as its O2_AGENT_URL. The mock stands in for the model: its default script plans two
options (a dry run, a change), runs the approved steps and reports `worked`; `[af-step:fail]` and `[af-verdict:worse]`
in the goal change the ending.

A link to an alert needs no Slack: with Slack approval off on the server, or no approvals channel chosen, a run an
alert starts waits for approval on its page. The ent CI shard runs this suite with Slack off.

A run that waits for an incident analysis needs helpers/o2ai_mock.py (O2AI_MOCK_URL is where it listens) behind the
agent mock's `--o2ai-url`, because the server has one O2_AGENT_URL for both agents.

AUTORESOLVE_REQUIRED=1 (set in ent CI) turns every skip of this suite into a failure, so a closed gate or a
missing mock cannot pass as silent skips. AUTORESOLVE_AGENT_MOCK_URL is where the agent mock listens.
"""

import base64
import logging
import os
import time
import uuid

import pytest
import requests

from support.wait import wait_until

log = logging.getLogger("o2-api.autoresolve")

ORG_ID = os.environ.get("TEST_ORG_ID", "default")
MOCK_URL = os.environ.get("AUTORESOLVE_AGENT_MOCK_URL", "http://127.0.0.1:5098").rstrip("/")
O2AI_MOCK_URL = os.environ.get("O2AI_MOCK_URL", "http://127.0.0.1:5498").rstrip("/")
USER_PASSWORD = "Complexpass#123"
# The mock answers at once; the slack covers a slow runner.
RUN_TIMEOUT = 60
# A request that never answers must not outlast a polling deadline: every request gets one, a poll a shorter one.
REQUEST_TIMEOUT = 20
POLL_REQUEST_TIMEOUT = 10
# Every state a run ends in, and where it waits for a person.
ENDED = ("worked", "no_change", "worse", "declined", "lapsed", "step_failed", "outcome_unknown", "failed")
WAITING = "waiting_approval"


def skip_or_fail(reason):
    """Skip, unless AUTORESOLVE_REQUIRED=1: the build is then expected to run this suite."""
    if os.environ.get("AUTORESOLVE_REQUIRED") == "1":
        pytest.fail(f"{reason} AUTORESOLVE_REQUIRED=1 — expected to run on this build.")
    pytest.skip(reason)


def unique(prefix):
    return f"{prefix}-{int(time.time())}{uuid.uuid4().hex[:6]}"


class TimedSession(requests.Session):
    """A session whose requests time out unless the caller says otherwise (the live stream does)."""

    def request(self, *args, **kwargs):
        kwargs.setdefault("timeout", REQUEST_TIMEOUT)
        return super().request(*args, **kwargs)


def basic_session(email, password):
    session = TimedSession()
    token = base64.b64encode(f"{email}:{password}".encode()).decode()
    session.headers.update({"Authorization": f"Basic {token}"})
    return session


class AutoResolveApi:
    """The /api/v2/{org}/autoresolve routes as one caller; runs it starts are finished on teardown."""

    def __init__(self, session, base, started):
        self.session = session
        self.base = base
        self.started = started

    def as_user(self, session):
        return AutoResolveApi(session, self.base, self.started)

    def url(self, path):
        return f"{self.base}api/v2/{ORG_ID}/autoresolve/{path}"

    def get(self, path, **kwargs):
        return self.session.get(self.url(path), **kwargs)

    def post(self, path, body=None):
        return self.session.post(self.url(path), json={} if body is None else body)

    def put(self, path, body):
        return self.session.put(self.url(path), json=body)

    def delete(self, path):
        return self.session.delete(self.url(path))

    def run(self, run_id):
        resp = self.get(f"runs/{run_id}", timeout=POLL_REQUEST_TIMEOUT)
        assert resp.status_code == 200, f"get run: {resp.status_code} {resp.text[:300]}"
        return resp.json()

    def runs_of(self, saved_id):
        """The runs of one saved AutoResolve, newest first."""
        resp = self.get("runs", params={"autoresolve_id": saved_id}, timeout=POLL_REQUEST_TIMEOUT)
        assert resp.status_code == 200, f"list runs: {resp.status_code} {resp.text[:300]}"
        return resp.json()["runs"]

    def start(self, goal, connection_ids):
        resp = self.post("runs", {"goal": goal, "connection_ids": connection_ids})
        assert resp.status_code == 201, f"start run: {resp.status_code} {resp.text[:300]}"
        run_id = resp.json()["run_id"]
        self.started.append(run_id)
        return run_id

    def wait_for(self, run_id, states, timeout=RUN_TIMEOUT):
        """The run once its state is one of `states`; a run that ended in another state fails at once."""

        def reached():
            run = self.run(run_id)
            return run if run["state"] in states or run["state"] in ENDED else None

        run = wait_until(reached, timeout=timeout, interval=0.5, msg=f"run {run_id} never reached {states}")
        assert run["state"] in states, f"run {run_id} ended as {run['state']}, not {states}: {run.get('outcome')}"
        return run

    def waiting(self, run_id):
        return self.wait_for(run_id, (WAITING,))

    def approve(self, run, option_id):
        return self.post(f"runs/{run['id']}/approve", {"option_id": option_id, "plan_fingerprint": run["plan"]["fingerprint"]})

    def decline(self, run):
        return self.post(f"runs/{run['id']}/decline", {"plan_fingerprint": run["plan"]["fingerprint"]})


def change_option(run):
    """The id of the plan's option whose step makes a change (the other only previews)."""
    return next(o["id"] for o in run["plan"]["options"] if any(s["kind"] == "change" for s in o["steps"]))


@pytest.fixture(scope="session")
def base():
    url = os.environ["ZO_BASE_URL"]
    return url if url.endswith("/") else url + "/"


@pytest.fixture(scope="session")
def root(base):
    return basic_session(os.environ["ZO_ROOT_USER_EMAIL"], os.environ["ZO_ROOT_USER_PASSWORD"])


@pytest.fixture(scope="session", autouse=True)
def _require_autoresolve(root, base):
    resp = root.get(f"{base}api/v2/{ORG_ID}/autoresolve/summary")
    if resp.status_code == 404:
        build = root.get(f"{base}config").json().get("build_type")
        if build == "opensource":
            skip_or_fail("AutoResolve is enterprise-only: this is an opensource build.")
        skip_or_fail(
            "AutoResolve is off (flag, master key or O2_AI_INTERNAL_SECRET missing): "
            f"summary answered 404 {resp.text[:200]}."
        )
    assert resp.status_code == 200, f"summary: {resp.status_code} {resp.text[:300]}"
    try:
        requests.get(f"{MOCK_URL}/_mock/health", timeout=3).raise_for_status()
    except requests.RequestException as e:
        skip_or_fail(f"The scripted agent mock does not answer at {MOCK_URL}: {e}.")


@pytest.fixture
def api(root, base):
    """The routes as root; every run started through it is declined (or let end) afterwards."""
    started = []
    caller = AutoResolveApi(root, base, started)
    yield caller
    for run_id in started:
        try:
            run = caller.wait_for(run_id, (WAITING, *ENDED), timeout=30)
            if run["state"] == WAITING:
                caller.decline(run)
        except Exception as e:
            log.warning("could not finish run %s: %s", run_id, e)


@pytest.fixture
def new_toolset(root, base):
    """Creates MCP toolsets a run can be started with; the mock agent never calls their URL."""
    toolsets = f"{base}api/{ORG_ID}/ai/toolsets"
    created = []

    def create():
        name = unique("ar-api")
        resp = root.post(
            toolsets,
            json={
                "name": name,
                "kind": "mcp",
                "description": "Scripted connection for the AutoResolve API suite",
                "data": {"url": "https://example.com/autoresolve-api/mcp", "headers": {}},
            },
        )
        assert resp.status_code == 200, f"toolset create: {resp.status_code} {resp.text[:300]}"
        toolset_id = resp.json()["id"]
        created.append(toolset_id)
        return {"id": toolset_id, "name": name, "delete": lambda: root.delete(f"{toolsets}/{toolset_id}")}

    yield create
    for toolset_id in created:
        root.delete(f"{toolsets}/{toolset_id}")


@pytest.fixture
def toolset(new_toolset):
    """An MCP toolset a run can be started with."""
    return new_toolset()


@pytest.fixture
def new_run(api, toolset):
    """Starts a run on the toolset and returns it once its plan waits for approval."""

    def start(markers=""):
        goal = f"Checkout error rate is above its threshold; bring it down {unique('g')} {markers}".strip()
        return api.waiting(api.start(goal, [toolset["id"]]))

    return start


@pytest.fixture
def saved_ids(api):
    """Append the id of every saved AutoResolve a test creates; they are deleted afterwards."""
    ids = []
    yield ids
    for saved_id in ids:
        api.delete(f"saved/{saved_id}")


def _quiet_alert(name, stream):
    """A scheduled alert that is switched off, so it never fires."""
    return {
        "name": name,
        "stream_type": "logs",
        "stream_name": stream,
        "is_real_time": False,
        "query_condition": {
            "type": "custom",
            "conditions": {"version": 2, "conditions": {"filterType": "group", "logicalOperator": "AND", "conditions": []}},
            "sql": None, "promql": None, "promql_condition": None, "aggregation": None,
            "vrl_function": None, "search_event_type": None, "multi_time_range": [],
        },
        "trigger_condition": {
            "period": 10, "operator": ">=", "threshold": 3, "frequency": 10, "cron": "",
            "frequency_type": "minutes", "silence": 10, "timezone": "UTC", "align_time": True,
        },
        "destinations": [], "context_attributes": {}, "row_template": "", "enabled": False,
    }


def _firing_alert(name, stream):
    """A scheduled alert that fires on its stream's one error row, checked every minute; off until a test turns it on."""
    return {
        "name": name,
        "stream_type": "logs",
        "stream_name": stream,
        "is_real_time": False,
        "query_condition": {
            "type": "sql", "conditions": None, "promql": "", "promql_condition": None,
            "sql": f'SELECT service_name, count(*) AS cnt FROM "{stream}" WHERE level = \'error\' GROUP BY service_name',
            "search_event_type": "ui", "vrl_function": None, "multi_time_range": [],
        },
        "trigger_condition": {
            "period": 10, "operator": ">=", "threshold": 1, "frequency": 1, "cron": "", "silence": 0,
            "frequency_type": "minutes", "timezone": "UTC", "tolerance_in_secs": 0,
        },
        "destinations": [], "context_attributes": {}, "row_template": "", "enabled": False,
    }


@pytest.fixture
def new_alert(root, base):
    """Creates scheduled alerts with no destination, switched off; each is switched off again and deleted afterwards.

    `fires=True` gives the alert its own stream and a query that matches the one row in it, so it fires once a test
    switches it on with `turn_on`. Other keywords replace fields of the alert body, as they do for `edit`, which
    saves the alert again and returns the response; `read` returns the alert as it is stored.
    """
    alerts = f"{base}api/v2/{ORG_ID}/alerts"
    created = []

    def create(fires=False, **changes):
        name = unique("ar_api_alert").replace("-", "_")
        stream = unique("ar_api_fire").replace("-", "_") if fires else "ar_api_stream"
        row = {"level": "error", "service_name": f"svc_{name}", "message": "checkout failed"}
        resp = root.post(f"{base}api/{ORG_ID}/{stream}/_json", json=[row])
        assert resp.status_code == 200, f"ingest: {resp.status_code} {resp.text[:300]}"
        body = {**(_firing_alert if fires else _quiet_alert)(name, stream), **changes}
        resp = root.post(f"{alerts}?folder=default", json=body)
        assert resp.status_code == 200, f"alert create: {resp.status_code} {resp.text[:300]}"
        alert_id = resp.json()["id"]
        created.append(alert_id)

        def switch(on):
            resp = root.patch(f"{alerts}/{alert_id}/enable?value={str(on).lower()}&folder=default")
            assert resp.status_code == 200, f"alert enable: {resp.status_code} {resp.text[:300]}"

        def edit(**edits):
            return root.put(f"{alerts}/{alert_id}?folder=default", json={**body, "id": alert_id, **edits})

        def read():
            resp = root.get(f"{alerts}/{alert_id}?folder=default")
            assert resp.status_code == 200, f"alert read: {resp.status_code} {resp.text[:300]}"
            return resp.json()

        turns = {"turn_on": lambda: switch(True), "turn_off": lambda: switch(False)}
        return {"id": alert_id, "name": name, "edit": edit, "read": read, **turns}

    yield create
    for alert_id in created:
        root.patch(f"{alerts}/{alert_id}/enable?value=false&folder=default")
        root.delete(f"{alerts}/{alert_id}?folder=default")


@pytest.fixture
def alert(new_alert):
    """A scheduled alert, switched off and with no destination; one ingested row creates its stream."""
    return new_alert()


@pytest.fixture
def analysis():
    """Scripts the next incident analysis: `analysis(cause, hold_secs)` makes it end with that cause after that long."""
    try:
        health = requests.get(f"{MOCK_URL}/_mock/health", timeout=3).json()
        requests.get(f"{O2AI_MOCK_URL}/_mock/health", timeout=3).raise_for_status()
    except (requests.RequestException, ValueError) as e:
        skip_or_fail(f"The o2-ai mock does not answer at {O2AI_MOCK_URL}: {e}.")
    if not health.get("forwards_to_o2ai"):
        skip_or_fail("The agent mock was started without --o2ai-url, so no incident analysis reaches the o2-ai mock.")

    def script(cause, hold_secs=0):
        answer = {"report": f"# Analysis\n\n{cause}\n", "probable_cause": cause, "hold_secs": hold_secs}
        resp = requests.post(f"{O2AI_MOCK_URL}/_mock/script", json={"responses": [answer]}, timeout=REQUEST_TIMEOUT)
        resp.raise_for_status()

    return script


@pytest.fixture
def alert_stranger(root, base, toolset):
    """A user who may edit and delete AutoResolves and change through the toolset, but holds nothing on alerts. Needs OpenFGA."""
    module = f"autoresolve:_all_{ORG_ID}"
    on_module = [(module, grant) for grant in ("AllowGet", "AllowPost", "AllowPut", "AllowDelete")]
    yield from _user_with_grants(root, base, "no_alerts", [*on_module, (f"ai_toolsets:{toolset['id']}", "AllowPut")])


@pytest.fixture
def alert_editor(root, base, toolset, alert):
    """A user who may edit and delete AutoResolves and update `alert`, but only read the toolset. Needs OpenFGA."""
    module = f"autoresolve:_all_{ORG_ID}"
    on_module = [(module, grant) for grant in ("AllowGet", "AllowPost", "AllowPut", "AllowDelete")]
    on_alert = [(f"alert:{alert['id']}", grant) for grant in ("AllowGet", "AllowPut")]
    on_toolset = [(f"ai_toolsets:{toolset['id']}", grant) for grant in ("AllowList", "AllowGet")]
    yield from _user_with_grants(root, base, "alert_editor", [*on_module, *on_alert, *on_toolset])


@pytest.fixture
def failing_destination(root, base):
    """The name of a webhook destination nothing listens on, so every notification to it fails at once."""
    name = unique("ar_api_dest").replace("-", "_")
    templates, destinations = f"{base}api/{ORG_ID}/alerts/templates", f"{base}api/{ORG_ID}/alerts/destinations"
    template = {"name": name, "body": '{"text": "{alert_name} is active"}', "type": "http", "title": ""}
    resp = root.post(templates, json=template)
    assert resp.status_code == 200, f"template create: {resp.status_code} {resp.text[:300]}"
    webhook = {"name": name, "url": "http://127.0.0.1:9/ar-api-never", "method": "post", "template": name, "headers": {}, "skip_tls_verify": False}
    resp = root.post(destinations, json=webhook)
    assert resp.status_code == 200, f"destination create: {resp.status_code} {resp.text[:300]}"
    yield name
    # The alert that names it is deleted first: `new_alert` is torn down before this fixture.
    root.delete(f"{destinations}/{name}")
    root.delete(f"{templates}/{name}")


@pytest.fixture
def alert_reader(root, base, toolset, alert):
    """A user who may start runs over the toolset and read `alert`, but not update it. Needs OpenFGA."""
    module = f"autoresolve:_all_{ORG_ID}"
    # A run's turns load a toolset only with read on it; list is what lets the person choose it.
    toolset_grants = [(f"ai_toolsets:{toolset['id']}", grant) for grant in ("AllowList", "AllowGet")]
    grants = [(module, "AllowGet"), (module, "AllowPost"), *toolset_grants, (f"alert:{alert['id']}", "AllowGet")]
    yield from _user_with_grants(root, base, "alert_reader", grants)


@pytest.fixture
def autoresolve_creator(root, base, toolset):
    """A user who may list and create AutoResolves and change through the toolset, but may not edit them. Needs OpenFGA."""
    module = f"autoresolve:_all_{ORG_ID}"
    listing = [(module, "AllowList"), (module, "AllowGet"), (module, "AllowPost")]
    grants = [*listing, (f"ai_toolsets:{toolset['id']}", "AllowPut")]
    yield from _user_with_grants(root, base, "create_only", grants)


def _user_with_grants(root, base, label, grants):
    """A new user holding one new role with `grants`; both are deleted afterwards."""
    if root.get(f"{base}api/{ORG_ID}/roles").status_code != 200:
        skip_or_fail("The roles API is unavailable: OpenFGA is not enabled.")
    tag = unique("ar_api").replace("-", "_")
    role = f"{tag}_{label}"
    email = f"{tag}@automation.local"
    resp = root.post(
        f"{base}api/{ORG_ID}/users",
        json={"email": email, "password": USER_PASSWORD, "first_name": "Auto", "last_name": "Resolve", "role": "user"},
    )
    assert resp.status_code in (200, 201), f"user create: {resp.status_code} {resp.text[:300]}"
    try:
        resp = root.post(f"{base}api/{ORG_ID}/roles", json={"role": role})
        assert resp.status_code in (200, 201), f"role create: {resp.status_code} {resp.text[:300]}"
        resp = root.put(
            f"{base}api/{ORG_ID}/roles/{role}",
            json={
                "add": [{"object": obj, "permission": perm} for obj, perm in grants],
                "remove": [],
                "add_users": [email],
                "remove_users": [],
            },
        )
        assert resp.status_code == 200, f"role grant: {resp.status_code} {resp.text[:300]}"
        yield basic_session(email, USER_PASSWORD)
    finally:
        root.delete(f"{base}api/{ORG_ID}/roles/{role}")
        root.delete(f"{base}api/{ORG_ID}/users/{email}")


@pytest.fixture
def rbac(root, base, toolset):
    """Users and roles for a refused approval. Needs OpenFGA: root bypasses every check.

    Role P may use the AutoResolve module and approve through the toolset; role Q only the module.
    The user holds Q.
    """
    if root.get(f"{base}api/{ORG_ID}/roles").status_code != 200:
        skip_or_fail("The roles API is unavailable: OpenFGA is not enabled.")
    # Role names are OpenFGA identifiers: underscores only, as the other RBAC suites name theirs.
    tag = unique("ar_api").replace("-", "_")
    roles = {"p": f"{tag}_approver", "q": f"{tag}_module_only"}
    email = f"{tag}@automation.local"
    module = f"autoresolve:_all_{ORG_ID}"
    grants = {
        "p": [(module, "AllowGet"), (module, "AllowPost"), (f"ai_toolsets:{toolset['id']}", "AllowPut")],
        "q": [(module, "AllowGet"), (module, "AllowPost")],
    }
    resp = root.post(
        f"{base}api/{ORG_ID}/users",
        json={"email": email, "password": USER_PASSWORD, "first_name": "Auto", "last_name": "Resolve", "role": "user"},
    )
    assert resp.status_code in (200, 201), f"user create: {resp.status_code} {resp.text[:300]}"
    try:
        for key, role in roles.items():
            resp = root.post(f"{base}api/{ORG_ID}/roles", json={"role": role})
            assert resp.status_code in (200, 201), f"role create: {resp.status_code} {resp.text[:300]}"
            resp = root.put(
                f"{base}api/{ORG_ID}/roles/{role}",
                json={
                    "add": [{"object": obj, "permission": perm} for obj, perm in grants[key]],
                    "remove": [],
                    "add_users": [email] if key == "q" else [],
                    "remove_users": [],
                },
            )
            assert resp.status_code == 200, f"role grant: {resp.status_code} {resp.text[:300]}"
        yield {"roles": roles, "session": basic_session(email, USER_PASSWORD)}
    finally:
        for role in roles.values():
            root.delete(f"{base}api/{ORG_ID}/roles/{role}")
        root.delete(f"{base}api/{ORG_ID}/users/{email}")
