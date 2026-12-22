"""An alert's cron needs the right field count (#18222), and the published schema allows a numeric threshold (#18201)."""
from __future__ import annotations

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from tests.alerts.test_v2 import _alert_payload


def _cron_alert(prereqs: dict[str, str], cron: str) -> dict:
    payload = _alert_payload(
        name=unique_name("cron_fields"),
        folder_id=prereqs["folder_id"],
        template=prereqs["template_name"],
        destination=prereqs["destination_name"],
        enabled=False,
    )
    payload["trigger_condition"].update({"frequency_type": "cron", "cron": cron})
    return payload


def _save(client: OpenObserveClient, prereqs: dict[str, str], payload: dict):
    return client.post("alerts", prefix="api/v2/", params={"folder": prereqs["folder_id"]}, json=payload)


def _delete_alert(client: OpenObserveClient, resp) -> None:
    if resp.status_code == 200:
        client.delete(f"alerts/{resp.json()['id']}", prefix="api/v2/")


def test_cron_with_five_fields_is_refused_with_the_expected_fields(client: OpenObserveClient, temp_alert_prereqs):
    """openobserve#18222: the rewrite ran before parsing, so `*/5 * * * *` surfaced as a parser caret error."""
    resp = _save(client, temp_alert_prereqs, _cron_alert(temp_alert_prereqs, "*/5 * * * *"))
    try:
        assert resp.status_code == 400, f"{resp.status_code} {resp.text}"
        assert "6 fields" in resp.json()["message"], resp.text
    finally:
        _delete_alert(client, resp)


@pytest.mark.parametrize("cron", ["0 */5 * * * *", "0 0 12 * * * 2099"])
def test_cron_with_six_or_seven_fields_is_saved(client: OpenObserveClient, temp_alert_prereqs, cron: str):
    """openobserve#18222: the field-count guard must not turn away the valid forms."""
    resp = _save(client, temp_alert_prereqs, _cron_alert(temp_alert_prereqs, cron))
    try:
        assert resp.status_code == 200, f"{cron!r}: {resp.status_code} {resp.text}"
    finally:
        _delete_alert(client, resp)


def test_condition_value_schema_accepts_a_number(client: OpenObserveClient, temp_alert_prereqs):
    """openobserve#18201: `Condition.value` was declared an object, so schema-validating clients refused a number.

    Only the schema half pins the bug (it was OpenAPI-only); the save half is a guard that a number round-trips.
    """
    spec = client.get("api-doc/openapi.json", prefix="").json()
    value_schema = spec["components"]["schemas"]["Condition"]["properties"]["value"]
    assert "$ref" not in value_schema and "properties" not in value_schema, value_schema
    declared = value_schema.get("type")
    allowed = declared is None or "number" in (declared if isinstance(declared, list) else [declared])
    assert allowed, f"a free-form value must declare no type or include number: {value_schema}"

    payload = _alert_payload(
        name=unique_name("cond_number"),
        folder_id=temp_alert_prereqs["folder_id"],
        template=temp_alert_prereqs["template_name"],
        destination=temp_alert_prereqs["destination_name"],
        enabled=False,
    )
    payload["query_condition"]["conditions"][0].update({"operator": ">=", "value": 200})
    resp = _save(client, temp_alert_prereqs, payload)
    try:
        assert resp.status_code == 200, f"{resp.status_code} {resp.text}"
    finally:
        _delete_alert(client, resp)
