"""Alert suppression rules: save validation, the function catalog and the Test (dry run) endpoint.

Contract: scratch_pad/build/wire-final.md of the suppression design; handlers in
src/api/management/src/request/alerts/suppression.rs. Catalog and Test are enterprise only, so an
OSS build answers both with 403; save validation runs in both builds.
"""

from __future__ import annotations

from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from tests.alerts.test_v2 import _alert_payload

V2 = "api/v2/"


def _rule(items: list[dict[str, Any]] | None = None, sql: str | None = None, **extra: Any) -> dict[str, Any]:
    rule: dict[str, Any] = {"conditions": {"match": "any", "items": items or []}}
    if sql is not None:
        rule["query"] = {"sql": sql}
    rule.update(extra)
    return rule


def _firing(alert_id: str, negate: bool = False) -> dict[str, Any]:
    return {"fn": "alert_firing", "args": {"alert_id": alert_id}, "negate": negate}


def _payload(prereqs: dict[str, str], suppression: dict[str, Any] | None, **overrides: Any) -> dict[str, Any]:
    payload = _alert_payload(
        name=unique_name("pyt_supp_alert"),
        folder_id=prereqs["folder_id"],
        template=prereqs["template_name"],
        destination=prereqs["destination_name"],
        enabled=False,
    )
    payload["suppression"] = suppression
    payload.update(overrides)
    return payload


def _create(client: OpenObserveClient, prereqs: dict[str, str], payload: dict[str, Any]):
    return client.post(f"alerts?folder={prereqs['folder_id']}", prefix=V2, json=payload)


@pytest.fixture
def enterprise(client: OpenObserveClient) -> bool:
    resp = client.get("alerts/suppression/functions", prefix=V2)
    assert resp.status_code in (200, 403), resp.text
    return resp.status_code == 200


@pytest.fixture
def created(client: OpenObserveClient) -> Generator[list[str], None, None]:
    ids: list[str] = []
    yield ids
    for alert_id in ids:
        client.delete(f"alerts/{alert_id}", prefix=V2)


@pytest.fixture
def target(client: OpenObserveClient, temp_alert_prereqs: dict[str, str], created: list[str]) -> str:
    """A plain scheduled alert other rules can reference."""
    resp = _create(client, temp_alert_prereqs, _payload(temp_alert_prereqs, None))
    assert resp.status_code == 200, resp.text
    created.append(resp.json()["id"])
    return resp.json()["id"]


def _rejected(client: OpenObserveClient, prereqs: dict[str, str], created: list[str], payload: dict[str, Any]) -> str:
    resp = _create(client, prereqs, payload)
    if resp.status_code == 200:
        created.append(resp.json()["id"])
    assert resp.status_code == 400, resp.text
    message = resp.json()["message"]
    assert message.startswith("Invalid suppression rule: "), message
    return message


def test_a_rule_round_trips_normalized_and_null_clears_it(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], created: list[str], target: str
):
    rule = _rule([_firing(target)], sql="  ", combine="and")
    resp = _create(client, temp_alert_prereqs, _payload(temp_alert_prereqs, rule))
    assert resp.status_code == 200, resp.text
    alert_id = resp.json()["id"]
    created.append(alert_id)
    got = client.get(f"alerts/{alert_id}", prefix=V2).json()
    # A blank query is dropped, and with it combine.
    assert got["suppression"] == {"conditions": {"match": "any", "items": [_firing(target)]}}, got

    payload = _payload(temp_alert_prereqs, None, name=got["name"])
    put = client.put(f"alerts/{alert_id}?folder={temp_alert_prereqs['folder_id']}", prefix=V2, json=payload)
    assert put.status_code == 200, put.text
    assert "suppression" not in client.get(f"alerts/{alert_id}", prefix=V2).json()


def test_an_empty_rule_is_stored_as_none(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], created: list[str]
):
    resp = _create(client, temp_alert_prereqs, _payload(temp_alert_prereqs, _rule(sql="")))
    assert resp.status_code == 200, resp.text
    created.append(resp.json()["id"])
    assert "suppression" not in client.get(f"alerts/{resp.json()['id']}", prefix=V2).json()


@pytest.mark.parametrize(
    ("items", "code"),
    [
        ([{"fn": "not_a_function", "args": {}}], "UnknownFunction"),
        ([{"fn": "alert_firing", "args": {"id": "x"}}], "InvalidArgs"),
        ([{"fn": "alert_firing", "args": {"alert_id": "2zzzzzzzzzzzzzzzzzzzzzzzzzz"}}], "ReferenceNotFound"),
        ([{"fn": "any_alert_firing_in_folder", "args": {"folder_id": "pyt_no_such_folder"}}], "ReferenceNotFound"),
        ([_firing("a")] * 11, "TooManyConditions"),
    ],
)
def test_a_bad_condition_is_refused(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], created: list[str], items: list, code: str
):
    message = _rejected(client, temp_alert_prereqs, created, _payload(temp_alert_prereqs, _rule(items)))
    assert f": {code}: " in message, message


@pytest.mark.parametrize(
    ("sql", "fragment"),
    [
        ("SELECT 1; SELECT 2", "only one statement is allowed"),
        ("DELETE FROM stream_pytest_data", "only a SELECT query is allowed"),
        ("SELEC 1", "InvalidQuery"),
        ('SELECT 1 FROM "pyt_no_such_stream_zz"', "not found"),
        ("SELECT '" + "x" * 8200 + "'", "QueryTooLong"),
    ],
)
def test_a_bad_query_is_refused(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], created: list[str], sql: str, fragment: str
):
    message = _rejected(client, temp_alert_prereqs, created, _payload(temp_alert_prereqs, _rule(sql=sql)))
    assert fragment in message, message


def test_a_realtime_alert_cannot_carry_a_rule(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], created: list[str]
):
    payload = _payload(temp_alert_prereqs, _rule(sql="SELECT 1 FROM stream_pytest_data"), is_real_time=True)
    message = _rejected(client, temp_alert_prereqs, created, payload)
    assert "RealtimeAlert" in message, message


def test_a_composite_alert_cannot_carry_a_rule(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], created: list[str], target: str
):
    payload = {
        "name": unique_name("pyt_supp_comp"),
        "alert_type": "composite",
        "composite_condition": {"expression": "{" + target + "}"},
        "destinations": [temp_alert_prereqs["destination_name"]],
        "suppression": _rule(sql="SELECT 1 FROM stream_pytest_data"),
    }
    resp = _create(client, temp_alert_prereqs, payload)
    if resp.status_code == 200:
        created.append(resp.json()["id"])
    assert resp.status_code == 400, resp.text
    assert resp.json().get("field") == "suppression", resp.text


def test_a_bare_aggregate_query_saves_with_a_warning(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], created: list[str]
):
    rule = _rule(sql="SELECT count(*) FROM stream_pytest_data")
    resp = _create(client, temp_alert_prereqs, _payload(temp_alert_prereqs, rule))
    assert resp.status_code == 200, resp.text
    created.append(resp.json()["id"])
    assert any("always returns one row" in w for w in resp.json().get("warnings", [])), resp.text


def test_the_list_says_which_alerts_have_a_rule(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], created: list[str], target: str
):
    resp = _create(client, temp_alert_prereqs, _payload(temp_alert_prereqs, _rule([_firing(target)])))
    assert resp.status_code == 200, resp.text
    with_rule = resp.json()["id"]
    created.append(with_rule)
    rows = client.get(f"alerts?folder={temp_alert_prereqs['folder_id']}", prefix=V2).json()["list"]
    has = {row["alert_id"]: row.get("has_suppression") for row in rows}
    assert has.get(with_rule) is True, rows
    assert has.get(target) is False, rows


def test_the_catalog_lists_both_functions_or_oss_refuses(client: OpenObserveClient, enterprise: bool):
    resp = client.get("alerts/suppression/functions", prefix=V2)
    if not enterprise:
        assert resp.status_code == 403, resp.text
        return
    functions = resp.json()["functions"]
    assert [f["name"] for f in functions] == ["alert_firing", "any_alert_firing_in_folder"], functions
    assert functions[0]["args"] == [{"name": "alert_id", "label": "Alert", "type": "alert_id", "required": True}]
    assert functions[0]["negated_label"] == "Alert is not firing"


def _test(client: OpenObserveClient, body: dict[str, Any]):
    return client.post("alerts/suppression/evaluate", prefix=V2, json=body)


def test_test_reports_every_part_and_a_broken_reference_inside_a_200(
    client: OpenObserveClient, enterprise: bool, target: str
):
    rule = _rule(
        [_firing(target), _firing("2zzzzzzzzzzzzzzzzzzzzzzzzzz")],
        sql="SELECT * FROM stream_pytest_data",
    )
    resp = _test(client, {"period_minutes": 10, "suppression": rule})
    if not enterprise:
        assert resp.status_code == 403, resp.text
        return
    assert resp.status_code == 200, resp.text
    body = resp.json()
    first, broken = body["conditions"]
    # The target is saved disabled, and a disabled alert is never firing.
    assert first["result"] is False and first["detail"] == "disabled", first
    assert broken["result"] is None and broken["error"]["code"] == "ReferenceNotFound", broken
    # The query still runs after a condition error.
    assert body["query"]["ran"] is True, body
    assert body["verdict"] is False and body["error"]["code"] == "ReferenceNotFound", body
    assert body["summary"] == "Not suppressed"
    assert body["combine"] == "or"


def test_test_counts_query_rows(client: OpenObserveClient, enterprise: bool):
    if not enterprise:
        pytest.skip("Test is enterprise only")
    rows = _test(client, {"period_minutes": 1440, "suppression": _rule(sql="SELECT * FROM stream_pytest_data")})
    assert rows.status_code == 200, rows.text
    assert rows.json()["query"]["rows"] in ("1", "2+"), rows.text
    assert rows.json()["verdict"] is True
    none = _test(
        client,
        {"period_minutes": 10, "suppression": _rule(sql="SELECT * FROM stream_pytest_data WHERE 1 = 0")},
    )
    assert none.status_code == 200, none.text
    assert none.json()["query"] == {"ran": True, "rows": "0"}, none.text
    assert none.json()["verdict"] is False


def test_test_refuses_a_rule_it_cannot_evaluate(client: OpenObserveClient, enterprise: bool):
    if not enterprise:
        pytest.skip("Test is enterprise only")
    unknown = _test(client, {"period_minutes": 10, "suppression": _rule([{"fn": "nope", "args": {}}])})
    assert unknown.status_code == 400, unknown.text
    assert "UnknownFunction" in unknown.json()["message"]
    period = _test(client, {"period_minutes": 0, "suppression": _rule(sql="SELECT 1")})
    assert period.status_code == 400, period.text

# ---- through real scheduler runs (enterprise) ---------------------------------


def _scheduled(alerts, stream: str, rule: dict[str, Any] | None = None) -> tuple[str, str]:
    from .multialert_helpers import fast_eval, simple_alert, uniq

    name = uniq("supp_run")
    payload = fast_eval(simple_alert(name), stream)
    payload["trigger_condition"]["threshold"] = 1
    if rule is not None:
        payload["suppression"] = rule
    resp = alerts.create_alert(payload)
    assert resp.status_code == 200, resp.text
    alert_id = alerts.find_alert_id(name)
    alerts.created.append(alert_id)
    return name, alert_id


def _row(alerts, name: str) -> dict[str, Any]:
    return next((a for a in alerts.list_alerts() if a.get("name") == name), {})


def test_a_firing_reference_suppresses_the_send_and_a_negated_one_does_not(alerts, enterprise: bool):
    from support.wait import wait_until

    from .multialert_helpers import uniq

    if not enterprise:
        pytest.skip("suppression is evaluated by enterprise builds only")
    stream = uniq("supp_run_stream")
    alerts.ingest(stream, [{"level": "error"} for _ in range(3)])
    source_name, source_id = _scheduled(alerts, stream)
    wait_until(
        lambda: _row(alerts, source_name).get("last_outcome") == "firing" or None,
        timeout=180, interval=5, msg="the referenced alert fires",
    )
    held_name, _ = _scheduled(alerts, stream, _rule([_firing(source_id)]))
    sent_name, _ = _scheduled(alerts, stream, _rule([_firing(source_id, negate=True)]))

    def _held():
        alerts.ingest(stream, [{"level": "error"}])
        row = _row(alerts, held_name)
        # The state row keeps a withheld run as firing; the summary marks the rule's hold.
        return row if row.get("suppression_summary") else None

    held = wait_until(_held, timeout=180, interval=5, msg="the rule withholds the send")
    assert held["has_suppression"] is True
    assert held["suppression_summary"] == f"Suppressed: Alert is firing: {source_name}", held
    assert alerts.notifications_for(held_name) == 0, "a suppressed run sent a notification"

    wait_until(
        lambda: _row(alerts, sent_name).get("last_outcome") in ("firing", "notify_failed") or None,
        timeout=180, interval=5, msg="a negated firing reference does not suppress",
    )
    assert "suppression_summary" not in _row(alerts, sent_name)
    statuses = [
        h for h in alerts._v2("get", f"alerts/history?alert_id={alerts.find_alert_id(held_name)}&size=20").json()["hits"]
        if h["status"] == "suppressed"
    ]
    assert statuses and statuses[0]["suppressed_by"], "history names the rule that withheld the run"

# ---- round 2: references, unknown keys, the row cap and the Test window ----------


def test_a_realtime_or_composite_reference_is_refused(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], created: list[str], target: str
):
    realtime = _create(client, temp_alert_prereqs, _payload(temp_alert_prereqs, None, is_real_time=True))
    assert realtime.status_code == 200, realtime.text
    created.append(realtime.json()["id"])
    message = _rejected(
        client, temp_alert_prereqs, created, _payload(temp_alert_prereqs, _rule([_firing(realtime.json()["id"])]))
    )
    assert ": RealtimeReference: " in message, message

    other = _create(client, temp_alert_prereqs, _payload(temp_alert_prereqs, None))
    assert other.status_code == 200, other.text
    created.append(other.json()["id"])
    composite = _create(
        client,
        temp_alert_prereqs,
        {
            "alert_type": "composite",
            "name": unique_name("pyt_supp_comp_ref"),
            "enabled": False,
            "destinations": [],
            "trigger_condition": {"silence": 15},
            "composite_condition": {"expression": "{" + target + "} && {" + other.json()["id"] + "}"},
        },
    )
    if composite.status_code != 200:
        pytest.skip(f"composite alerts unavailable here: {composite.status_code} {composite.text}")
    composite_id = composite.json().get("id") or composite.json().get("alert_id")
    created.insert(0, composite_id)  # deleted first: it holds its children
    message = _rejected(
        client, temp_alert_prereqs, created, _payload(temp_alert_prereqs, _rule([_firing(composite_id)]))
    )
    assert ": CompositeReference: " in message, message


@pytest.mark.parametrize(
    "rule",
    [
        {"conditions": {"items": []}, "query": {"sql": "SELECT 1 FROM stream_pytest_data"}, "extra": 1},
        {"conditions": {"items": [{"fn": "alert_firing", "args": {"alert_id": "x"}, "weight": 2}]}},
        {"conditions": {"items": [], "mode": "any"}},
    ],
)
def test_unknown_keys_are_refused(
    client: OpenObserveClient, temp_alert_prereqs: dict[str, str], created: list[str], rule: dict[str, Any]
):
    message = _rejected(client, temp_alert_prereqs, created, _payload(temp_alert_prereqs, rule))
    assert ": InvalidRule: " in message and "unknown field" in message, message


def test_test_caps_a_query_limit_at_two_rows(client: OpenObserveClient, enterprise: bool):
    if not enterprise:
        pytest.skip("Test is enterprise only")
    resp = _test(
        client,
        {"period_minutes": 1440, "suppression": _rule(sql="SELECT * FROM stream_pytest_data LIMIT 100")},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["query"] == {"ran": True, "rows": "2+"}, resp.text


def test_test_is_held_to_the_stream_max_query_range(alerts, client: OpenObserveClient, enterprise: bool):
    from .multialert_helpers import uniq

    if not enterprise:
        pytest.skip("Test is enterprise only")
    stream = uniq("supp_range_stream")
    alerts.ingest(stream, [{"level": "error"} for _ in range(2)])
    settings = client.put(f"streams/{stream}/settings?type=logs", json={"max_query_range": 1})
    assert settings.status_code == 200, settings.text
    rule = _rule(sql=f'SELECT * FROM "{stream}"')
    within = _test(client, {"period_minutes": 60, "suppression": rule})
    assert within.status_code == 200, within.text
    assert "error" not in within.json()["query"], within.text
    beyond = _test(client, {"period_minutes": 61, "suppression": rule})
    assert beyond.status_code == 200, beyond.text
    query = beyond.json()["query"]
    assert query["ran"] is True and query["rows"] is None, query
    assert query["error"]["code"] == "InvalidQuery", query
    assert "max query range of 1 hours" in query["error"]["message"], query
    client.delete(f"streams/{stream}?type=logs")


def test_a_query_with_its_own_limit_still_holds_a_scheduled_run(alerts, enterprise: bool):
    from support.wait import wait_until

    from .multialert_helpers import uniq

    if not enterprise:
        pytest.skip("suppression is evaluated by enterprise builds only")
    stream = uniq("supp_limit_stream")
    alerts.ingest(stream, [{"level": "error"} for _ in range(3)])
    name, _ = _scheduled(alerts, stream, _rule(sql=f'SELECT * FROM "{stream}" LIMIT 50'))

    def _held():
        alerts.ingest(stream, [{"level": "error"}])
        return _row(alerts, name).get("suppression_summary")

    summary = wait_until(_held, timeout=180, interval=5, msg="the query-only rule holds the run")
    assert summary == "Suppressed: Query returned 2+ rows", summary