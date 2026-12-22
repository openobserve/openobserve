"""An overwrite import of a realtime pipeline may keep its own source stream, but not take another pipeline's (#17188)."""

from __future__ import annotations

import uuid
from collections.abc import Generator

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from tests.regression.test_pipeline_move_realtime_source import _payload, _stored


@pytest.fixture
def source_stream(client: OpenObserveClient) -> Generator[str, None, None]:
    stream = unique_name("pt_ovr_src")
    client.streams.ingest_json(stream, [{"msg": "seed"}])
    yield stream
    client.streams.delete(stream)
    client.streams.delete(f"{stream}_out")


@pytest.fixture
def pipeline_names(client: OpenObserveClient) -> Generator[list[str], None, None]:
    names: list[str] = []
    yield names
    for p in client.get("pipelines").json().get("list", []):
        if p["name"] in names:
            client.delete(f"pipelines/{p['pipeline_id']}")


def test_overwrite_import_of_a_realtime_pipeline_keeps_its_own_source(
    client: OpenObserveClient, source_stream: str, pipeline_names: list[str]
):
    """openobserve#17188: the pipeline collided with itself, so an overwrite import answered 400 for every user."""
    name = unique_name("pt_ovr_p")
    pipeline_names.append(name)
    pipeline_id = uuid.uuid4().hex[:20]
    body = {**_payload(name, source_stream), "pipeline_id": pipeline_id, "id": pipeline_id}

    first = client.post("pipelines?overwrite=true", json=body)
    assert first.status_code == 200, f"{first.status_code} {first.text}"
    again = client.post("pipelines?overwrite=true", json={**body, "description": "second import"})
    assert again.status_code == 200, f"re-importing the same pipeline must succeed: {again.status_code} {again.text}"

    stored = _stored(client, name)
    assert stored is not None and stored["pipeline_id"] == pipeline_id, stored
    assert stored["description"] == "second import", stored


def test_overwrite_import_still_refuses_a_stream_another_pipeline_reads(
    client: OpenObserveClient, source_stream: str, pipeline_names: list[str]
):
    """openobserve#17188: guard, not a pin (it passed before the fix): the exclusivity rule stays for a different pipeline."""
    holder, other = unique_name("pt_ovr_hold"), unique_name("pt_ovr_other")
    pipeline_names += [holder, other]
    assert client.post("pipelines", json=_payload(holder, source_stream)).status_code == 200

    other_id = uuid.uuid4().hex[:20]
    resp = client.post("pipelines?overwrite=true", json={**_payload(other, source_stream), "pipeline_id": other_id})
    assert resp.status_code == 400, f"{resp.status_code} {resp.text}"
    assert _stored(client, other) is None, "the refused import must not be stored"
