"""A mixed or incomplete ServiceNow sign-in is refused at save and nothing is written (openobserve#18407)."""
from __future__ import annotations

from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name

from .test_destinations_api import template_name  # noqa: F401

URL = "https://example.com/api/now/table/incident"
PASSWORD_REF = "{{secrets.PYT_FAKE}}"
KEY_REF = "{{secrets.PYT_FAKE_KEY}}"
BASIC = {"servicenow_auth": "basic", "servicenow_username": "pyt_user", "servicenow_password": PASSWORD_REF}
API_KEY = {"servicenow_auth": "api_key"}
KEY_HEADER = {"x-sn-apikey": KEY_REF}


def _destination(
    name: str,
    template: str,
    metadata: dict[str, str],
    headers: dict[str, str],
    platform: str | None = "servicenow",
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "name": name,
        "url": URL,
        "method": "post",
        "type": "http",
        "template": template,
        "skip_tls_verify": False,
        "metadata": metadata,
        "headers": headers,
    }
    if platform:
        body["destination_type_name"] = platform
    return body


def _without(metadata: dict[str, str], key: str) -> dict[str, str]:
    return {k: v for k, v in metadata.items() if k != key}


# metadata, headers, platform, the part of the refusal that names the field
REFUSED = {
    "unknown-method": (
        {"servicenow_auth": "oauth"}, {}, "servicenow", "servicenow_auth must be basic or api_key",
    ),
    "basic-no-username": (
        _without(BASIC, "servicenow_username"), {}, "servicenow", "needs servicenow_username",
    ),
    "username-with-colon": (
        BASIC | {"servicenow_username": "pyt:user"}, {}, "servicenow", "servicenow_username cannot contain ':'",
    ),
    "username-is-a-reference": (
        BASIC | {"servicenow_username": PASSWORD_REF}, {}, "servicenow", "servicenow_username is plain text",
    ),
    "typed-password": (
        BASIC | {"servicenow_password": "typed-placeholder"}, {}, "servicenow",
        "servicenow_password must be exactly one",
    ),
    "password-without-method": (
        {"servicenow_password": PASSWORD_REF}, {}, "servicenow", "servicenow_password is only used when",
    ),
    "basic-plus-authorization-header": (
        BASIC, {"Authorization": "Basic placeholder"}, "servicenow", "Remove the Authorization header",
    ),
    "basic-plus-api-key-header": (
        BASIC, KEY_HEADER, "servicenow", "x-sn-apikey header is only used when",
    ),
    "api-key-without-header": (
        API_KEY, {}, "servicenow", "needs an x-sn-apikey header",
    ),
    "api-key-typed-header": (
        API_KEY, {"x-sn-apikey": "typed-placeholder"}, "servicenow", "x-sn-apikey header must be exactly one",
    ),
    "api-key-plus-username": (
        API_KEY | {"servicenow_username": "pyt_user"}, KEY_HEADER, "servicenow",
        "servicenow_username is only used when",
    ),
    "not-a-servicenow-destination": (
        API_KEY, {}, None, "servicenow_auth is only used by a ServiceNow destination",
    ),
}


@pytest.mark.parametrize(("metadata", "headers", "platform", "refusal"), REFUSED.values(), ids=REFUSED.keys())
def test_bad_sign_in_is_refused_and_not_saved(
    client: OpenObserveClient,
    template_name: str,  # noqa: F811
    metadata: dict[str, str],
    headers: dict[str, str],
    platform: str | None,
    refusal: str,
):
    name = unique_name("pyt_sn_bad")
    try:
        resp = client.post("alerts/destinations", json=_destination(name, template_name, metadata, headers, platform))

        assert resp.status_code == 400, f"{resp.status_code} {resp.text[:300]}"
        assert refusal in resp.json()["message"], resp.text[:300]
        assert client.alerts.get_destination(name).status_code == 404, "the refused destination was saved"
    finally:
        client.alerts.delete_destination(name)


def test_destination_without_a_sign_in_method_saves_and_reads_back(
    client: OpenObserveClient,
    template_name: str,  # noqa: F811
):
    name = unique_name("pyt_sn_plain")
    metadata = {"prebuilt_type": "servicenow"}
    headers = {"Authorization": "Basic placeholder", "Content-Type": "application/json"}
    try:
        resp = client.post("alerts/destinations", json=_destination(name, template_name, metadata, headers))
        assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"

        read = client.alerts.get_destination(name)

        assert read.status_code == 200, f"{read.status_code}"
        saved = read.json()
        assert saved["name"] == name
        assert saved["url"] == URL
        assert saved["destination_type_name"] == "servicenow"
        assert saved["template"] == template_name
        assert saved["metadata"] == metadata
        assert saved["headers"] == headers
    finally:
        client.alerts.delete_destination(name)
