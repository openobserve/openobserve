"""Function update branches, names the UI refuses but the API accepts, and VRL #ResultArray# on /functions/test."""
from __future__ import annotations

import urllib.parse
from collections.abc import Generator

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name


def _body(name: str, function: str) -> dict:
    return {"name": name, "function": function, "params": "row", "transType": 0}


def _stored(client: OpenObserveClient, name: str) -> dict | None:
    resp = client.get("functions")
    assert resp.status_code == 200, resp.text
    return next((f for f in resp.json()["list"] if f["name"] == name), None)


@pytest.fixture
def made(client: OpenObserveClient) -> Generator[list[str], None, None]:
    names: list[str] = []
    yield names
    for name in names:
        client.delete(f"functions/{urllib.parse.quote(name, safe='')}")


def test_update_of_missing_function_is_404_and_creates_nothing(client: OpenObserveClient):
    name = unique_name("lpf2p_fnmissing")

    resp = client.put(f"functions/{name}", json=_body(name, ".a = 1\n."))

    assert resp.status_code == 404, f"expected 404, got {resp.status_code} {resp.text}"
    assert resp.json()["message"] == "Function not found"
    assert _stored(client, name) is None, "a PUT on a missing function must not create it"


def test_update_with_unchanged_body_returns_the_function_not_a_save(client: OpenObserveClient, made: list[str]):
    name = unique_name("lpf2p_fnsame")
    made.append(name)
    created = client.post("functions", json=_body(name, ".lpf2p = 1\n."))
    assert created.status_code == 200, created.text
    stored = _stored(client, name)
    assert stored is not None

    resp = client.put(f"functions/{name}", json=stored)

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "message" not in body, f"an unchanged PUT must short-circuit, not save: {body}"
    assert body["name"] == name and body["function"] == stored["function"], body


@pytest.mark.parametrize("label", ["has space", "has/slash", "9leading_digit"])
def test_names_the_ui_refuses_are_accepted_and_stay_manageable_by_url(
    client: OpenObserveClient, made: list[str], label: str
):
    """The UI name rule is stricter than the server's; such a function must still be editable and deletable."""
    name = f"{label}_{unique_name('lpf2p')}"
    made.append(name)
    url = f"functions/{urllib.parse.quote(name, safe='')}"

    created = client.post("functions", json=_body(name, ".v = 1\n."))
    assert created.status_code == 200, f"create refused {name!r}: {created.status_code} {created.text}"
    assert _stored(client, name) is not None

    updated = client.put(url, json=_body(name, ".v = 2\n."))
    assert updated.status_code == 200, f"update by URL failed for {name!r}: {updated.status_code} {updated.text}"
    assert ".v = 2" in _stored(client, name)["function"], "the update did not reach the stored body"

    deleted = client.delete(url)
    assert deleted.status_code == 200, f"delete by URL failed for {name!r}: {deleted.status_code} {deleted.text}"
    assert _stored(client, name) is None, f"{name!r} is still listed after delete"


EVENTS = [{"level": "info", "m": 1}, {"level": "error", "m": 2}]


def _run_test(client: OpenObserveClient, function: str):
    return client.post("functions/test", json={"function": function, "events": EVENTS})


def test_result_array_vrl_that_returns_an_object_is_refused(client: OpenObserveClient):
    resp = _run_test(client, '#ResultArray#\n. = {"a": 1}\n.')

    assert resp.status_code == 400, f"expected 400, got {resp.status_code} {resp.text}"
    assert resp.json()["message"] == "the function must return an array"


def test_result_array_vrl_can_filter_and_fan_out_events(client: OpenObserveClient):
    filtered = _run_test(client, '#ResultArray#\n. = filter(.) -> |_i, v| { v.level == "error" }\n.')
    assert filtered.status_code == 200, filtered.text
    assert [r["event"] for r in filtered.json()["results"]] == [{"level": "error", "m": 2}]

    fanned = _run_test(client, '#ResultArray#\n. = push(array!(.), {"level": "added", "m": 3})\n.')
    assert fanned.status_code == 200, fanned.text
    assert [r["event"]["m"] for r in fanned.json()["results"]] == [1, 2, 3]
