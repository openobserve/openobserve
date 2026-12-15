"""o2-enterprise#519: a destination URL that is not a well-formed http(s) URL is refused at save."""
from __future__ import annotations

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name


def _destination(name: str, template: str, url: str) -> dict:
    return {"name": name, "url": url, "method": "post", "skip_tls_verify": False, "template": template, "headers": {}, "type": "http"}


@pytest.mark.parametrize(
    "url",
    ["not a url", "http://", "ftp://example.com/x", "example.com/hook", "javascript:alert(1)"],
    ids=["not-a-url", "empty-host", "ftp", "no-scheme", "javascript"],
)
def test_malformed_destination_url_is_refused_and_not_saved(client: OpenObserveClient, template_name: str, url: str):
    name = unique_name("pyt_badurl")
    resp = client.post("alerts/destinations", json=_destination(name, template_name, url))
    try:
        assert resp.status_code == 400, f"{url!r}: {resp.status_code} {resp.text[:300]}"
        assert client.alerts.get_destination(name).status_code != 200, "the refused destination was saved"
    finally:
        client.alerts.delete_destination(name)


def test_well_formed_https_destination_url_is_accepted(client: OpenObserveClient, template_name: str):
    name = unique_name("pyt_goodurl")
    try:
        resp = client.post("alerts/destinations", json=_destination(name, template_name, "https://example.com/hook"))
        assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
    finally:
        client.alerts.delete_destination(name)
