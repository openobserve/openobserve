"""Pipeline IN / NOT IN fold a string list item against a raw JSON boolean only when case_insensitive is on (#17997)."""

from __future__ import annotations

from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from support.pipeline_routing import ingest_until_routed
from tests.pipelines.test_pipeline_condition_operators import _condition_payload
from tests.pipelines.test_pipeline_regression import _delete_pipeline_by_name, _find_pipeline

RECORDS = [{"flag": True, "tag": "T"}, {"flag": False, "tag": "F"}]


def _cond(operator: str, value: str, ignore_case: bool) -> dict[str, Any]:
    cond: dict[str, Any] = {"column": "flag", "operator": operator, "value": [value]}
    if ignore_case:
        cond["case_insensitive"] = True
    return cond


# an empty route cannot be waited on, so every case is phrased to route at least one record
@pytest.mark.parametrize(
    ("condition", "kept"),
    [
        pytest.param(_cond("in", "TRUE", True), ["T"], id="ci-in-TRUE-matches-true"),
        pytest.param(_cond("not_in", "TRUE", True), ["F"], id="ci-not_in-TRUE-drops-true"),
        pytest.param(_cond("in", "FALSE", True), ["F"], id="ci-in-FALSE-matches-false-not-true"),
        pytest.param(_cond("not_in", "FALSE", True), ["T"], id="ci-not_in-FALSE-drops-false"),
        pytest.param(_cond("not_in", "TRUE", False), ["F", "T"], id="cs-not_in-TRUE-keeps-both"),
        pytest.param(_cond("not_in", "FALSE", False), ["F", "T"], id="cs-not_in-FALSE-keeps-both"),
        pytest.param(_cond("in", "true", False), ["T"], id="cs-in-lowercase-true-matches"),
        pytest.param(_cond("in", "false", False), ["F"], id="cs-in-lowercase-false-matches"),
    ],
)
def test_bool_in_list_case_folding(client: OpenObserveClient, condition: dict[str, Any], kept: list[str]):
    """openobserve#17997: IN ["TRUE"] with ignore-case on must match a raw true, as SQL lower(col) does."""
    name = unique_name("pyt_17997")
    source = unique_name("pyt_17997_src").lower()
    destination = f"{source}_out"
    try:
        resp = client.post(f"{source}/_json", json=[{"flag": True, "tag": "seed"}])
        assert resp.status_code == 200, f"seed ingest failed: {resp.status_code} {resp.text}"
        resp = client.post("pipelines", json=_condition_payload(name, source, destination, condition))
        assert resp.status_code == 200, f"create failed: {resp.status_code} {resp.text}"
        assert _find_pipeline(client, name), f"{name} is not listed after create"

        got = sorted(row["tag"] for row in ingest_until_routed(client, source, destination, RECORDS))
        assert got == kept, f"{condition}: routed {got}, expected {kept}"
    finally:
        _delete_pipeline_by_name(client, name)
        for stream in (source, destination):
            client.delete(f"streams/{stream}?type=logs")
