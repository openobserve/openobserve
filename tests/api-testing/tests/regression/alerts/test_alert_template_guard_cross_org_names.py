"""openobserve#16772 (#17554): a user template stays in its own org; only system templates are shared across orgs."""
from __future__ import annotations

import pytest

from support.client import OpenObserveClient
from support.wait import wait_until
from tests.alerts.multialert_helpers import uniq
from tests.alerts.test_templates_api import _body

SYSTEM_TEMPLATE = "prebuilt_webhook"


def _destination(name: str, template: str) -> dict:
    return {"name": name, "url": "http://localhost:1/x", "method": "post", "template": template, "type": "http"}


@pytest.fixture
def default_template_and_other_org(client: OpenObserveClient):
    """A user template in `default`, a fresh other org, and a list the test adds its destinations to."""
    other_org = uniq("e2e_16772_org")
    stream = uniq("e2e_16772_seed")
    template = uniq("e2e_16772_tpl")
    destinations: list[str] = []
    try:
        assert client.post(f"{stream}/_json", org=other_org, json=[{"level": "info"}]).status_code == 200
        assert client.alerts.create_template({"name": template, **_body("{alert_name}")}).status_code == 200
        yield {"org": other_org, "template": template, "destinations": destinations}
    finally:
        for name in destinations:
            client.alerts.delete_destination(name, org=other_org)
        client.streams.delete(stream, org=other_org)
        wait_until(
            lambda: client.alerts.delete_template(template).status_code in (200, 404), timeout=10, msg="template deleted"
        )


def test_another_org_cannot_bind_a_default_user_template(client: OpenObserveClient, default_template_and_other_org):
    """Saving a destination in another org with a `default` user template is refused as an unknown template."""
    ctx = default_template_and_other_org
    name = uniq("e2e_16772_dest")
    ctx["destinations"].append(name)

    resp = client.post("alerts/destinations", org=ctx["org"], json=_destination(name, ctx["template"]))

    assert resp.status_code == 400, resp.text
    assert resp.json()["message"] == f"template '{ctx['template']}' does not exist", resp.text
    assert client.alerts.get_destination(name, org=ctx["org"]).status_code == 404


def test_another_orgs_template_list_omits_a_default_user_template(
    client: OpenObserveClient, default_template_and_other_org
):
    """The template is listed in `default` and absent from the other org's list."""
    ctx = default_template_and_other_org

    home = client.get("alerts/templates")
    other = client.get("alerts/templates", org=ctx["org"])

    assert home.status_code == 200, home.text
    assert other.status_code == 200, other.text
    assert ctx["template"] in {t["name"] for t in home.json()}
    assert ctx["template"] not in {t["name"] for t in other.json()}


def test_another_org_still_binds_a_system_template(client: OpenObserveClient, default_template_and_other_org):
    """The same destination bound to a system template saves, so the refusal above is about ownership."""
    ctx = default_template_and_other_org
    name = uniq("e2e_16772_dest")
    ctx["destinations"].append(name)

    resp = client.post("alerts/destinations", org=ctx["org"], json=_destination(name, SYSTEM_TEMPLATE))

    assert resp.status_code == 200, resp.text
    saved = client.alerts.get_destination(name, org=ctx["org"])
    assert saved.status_code == 200, saved.text
    assert saved.json()["template"] == SYSTEM_TEMPLATE
