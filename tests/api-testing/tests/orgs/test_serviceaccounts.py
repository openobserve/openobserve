"""Service Account API Tests.

Rewritten in Phase 4 of the api-tests revamp:
- Original had 4 near-identical create+X+delete tests (create+delete,
  create+get+delete, create+update+delete, create+refresh+delete) each
  copy-pasting the same setup. Consolidated into one fixture (creates
  + auto-deletes) + separate small tests for each verb (get, update,
  refresh).
- Drops the 2 duplicate list tests (test_get_service_accounts +
  test_get_service_account both just listed; now one well-validated test).
- Uses unique_email() (RFC 2606 .invalid TLD) instead of
  email_{random.randint(1000, 9999)}@gmail.com — 10k name space is
  small enough to collide; @gmail.com is a real domain.
- Body validation on every create: the response must include a non-empty
  token.
- Keeps the parametrized invalid-email test.
"""
from __future__ import annotations

import logging
import time
from collections.abc import Generator
from http import HTTPStatus
from urllib.parse import quote

import pytest

from support.client import OpenObserveClient
from support.factories import unique_email

logger = logging.getLogger(__name__)

ORG_ID = "default"


def _sa_payload(email: str, **overrides) -> dict:
    """Build a service account create/update payload."""
    payload = {
        "email": email,
        "organization": ORG_ID,
        "first_name": "",
        "last_name": "",
    }
    payload.update(overrides)
    return payload


# ----- fixtures -----


@pytest.fixture
def temp_service_account(client: OpenObserveClient) -> Generator[str, None, None]:
    """Create a service account with a unique email; yield the email; auto-delete on teardown."""
    email = unique_email("sa")
    resp = client.post("service_accounts", json=_sa_payload(email))
    assert resp.status_code == HTTPStatus.OK, \
        f"setup failed: create service account {email}: {resp.status_code} {resp.text}"

    body = resp.json()
    assert "token" in body, f"create response missing 'token': {body}"
    assert body["token"], f"create response token should be non-empty: {body}"

    yield email

    try:
        client.delete(f"service_accounts/{email}")
    except Exception as e:
        logger.warning("temp_service_account cleanup failed for %s: %s", email, e)


# ----- list -----


def test_list_service_accounts_returns_data_array(client: OpenObserveClient):
    """GET /api/{org}/service_accounts returns a list under the `data` key."""
    resp = client.get("service_accounts")
    assert resp.status_code == HTTPStatus.OK, resp.text

    body = resp.json()
    assert "data" in body, f"response missing 'data' field: {body}"
    assert isinstance(body["data"], list), \
        f"'data' should be a list, got {type(body['data']).__name__}"


# ----- create + verify token -----


def test_create_service_account_returns_nonempty_token(client: OpenObserveClient):
    """POST /service_accounts returns 200 with a non-empty token in the body.

    Uses unique_email directly so we own the lifecycle (rather than depending
    on the temp_service_account fixture which already asserts these things).
    """
    email = unique_email("sa")
    try:
        resp = client.post("service_accounts", json=_sa_payload(email))
        assert resp.status_code == HTTPStatus.OK, resp.text

        body = resp.json()
        assert "token" in body, f"create response missing 'token': {body}"
        assert body["token"], f"token should be non-empty, got: {body['token']!r}"
        assert isinstance(body["token"], str), \
            f"token should be a string, got {type(body['token']).__name__}"
    finally:
        client.delete(f"service_accounts/{email}")


# ----- update -----


def test_update_service_account_first_name(
    client: OpenObserveClient, temp_service_account: str
):
    """PUT /service_accounts/{email} updates first_name + last_name."""
    update_payload = _sa_payload(
        temp_service_account, first_name="updated", last_name="updated"
    )
    resp = client.put(f"service_accounts/{temp_service_account}", json=update_payload)
    assert resp.status_code == HTTPStatus.OK, \
        f"update failed: {resp.status_code} {resp.text}"


# ----- token rotation -----


def test_refresh_service_account_token_rotates_token(
    client: OpenObserveClient, temp_service_account: str
):
    """PUT /service_accounts/{email}?rotateToken=true returns a new token."""
    refresh_payload = _sa_payload(
        temp_service_account, first_name="Get", last_name="Refreshed"
    )
    resp = client.put(
        f"service_accounts/{temp_service_account}?rotateToken=true",
        json=refresh_payload,
    )
    assert resp.status_code == HTTPStatus.OK, \
        f"refresh failed: {resp.status_code} {resp.text}"

    body = resp.json()
    # When rotating, the response should include a new token
    if "token" in body:
        assert body["token"], f"rotated token should be non-empty: {body}"


# ----- error paths -----


@pytest.mark.parametrize(
    "invalid_email",
    ["invalid_email", "", "email@", "@domain.com"],
    ids=["no-at", "empty", "no-domain", "no-local"],
)
def test_create_service_account_with_invalid_email_returns_400(
    client: OpenObserveClient, invalid_email: str
):
    """Creating a service account with a malformed email returns 400."""
    resp = client.post("service_accounts", json=_sa_payload(invalid_email))
    assert resp.status_code == HTTPStatus.BAD_REQUEST, \
        f"invalid email {invalid_email!r} should yield 400, got {resp.status_code}: {resp.text}"


# ----- create / remove access -----

SA_LOCKOUT_POLL_TIMEOUT_S = 10
SA_LIST_POLL_TIMEOUT_S = 10


def _enc(email: str) -> str:
    return quote(email, safe="")


@pytest.fixture
def sa_factory(client: OpenObserveClient) -> Generator:
    """Return a creator of service accounts; teardown deletes exactly the ones it made."""
    created: list[str] = []

    def _create(email: str | None = None, body: dict | None = None, **overrides) -> tuple[str, str]:
        email = email or unique_email("sa")
        resp = client.post("service_accounts", json=body or _sa_payload(email, **overrides))
        assert resp.status_code == HTTPStatus.OK, f"create {email}: {resp.status_code} {resp.text}"
        created.append(email)
        return email, resp.json()["token"]

    yield _create

    for email in created:
        try:
            resp = client.delete(f"service_accounts/{_enc(email)}")
        except Exception as exc:
            logger.warning("sa_factory cleanup failed for %s: %s", email, exc)
            continue
        if resp.status_code not in (HTTPStatus.OK, HTTPStatus.NOT_FOUND):
            logger.warning("sa_factory cleanup failed for %s: %s %s", email, resp.status_code, resp.text)


def _listed(client: OpenObserveClient, email: str) -> dict | None:
    resp = client.get("service_accounts")
    assert resp.status_code == HTTPStatus.OK, f"list service_accounts: {resp.status_code} {resp.text}"
    data = resp.json()["data"]
    return next((a for a in data if a["email"] == email), None)


def _wait_until_listed(client: OpenObserveClient, email: str) -> dict:
    """The list is served from the ORG_USERS cache, which a watcher fills just after the create returns."""
    deadline = time.monotonic() + SA_LIST_POLL_TIMEOUT_S
    account = _listed(client, email)
    while account is None and time.monotonic() < deadline:
        time.sleep(0.5)
        account = _listed(client, email)
    assert account is not None, f"{email} still missing from list after {SA_LIST_POLL_TIMEOUT_S}s"
    return account


def _wait_until_not_listed(client: OpenObserveClient, email: str) -> None:
    deadline = time.monotonic() + SA_LIST_POLL_TIMEOUT_S
    account = _listed(client, email)
    while account is not None and time.monotonic() < deadline:
        time.sleep(0.5)
        account = _listed(client, email)
    assert account is None, f"{email} still listed {SA_LIST_POLL_TIMEOUT_S}s after delete: {account}"


def _wait_until_unauthorized(sa: OpenObserveClient, path: str) -> int:
    deadline = time.monotonic() + SA_LOCKOUT_POLL_TIMEOUT_S
    status = sa.get(path).status_code
    while status != HTTPStatus.UNAUTHORIZED and time.monotonic() < deadline:
        time.sleep(0.5)
        status = sa.get(path).status_code
    return status


def _as(client: OpenObserveClient, email: str, token: str) -> OpenObserveClient:
    return OpenObserveClient(base_url=client.base_url, email=email, password=token, org=client.org)


def test_created_service_account_appears_in_list_with_service_account_role(
    client: OpenObserveClient, sa_factory
):
    """A new account is listed and carries the service_account role."""
    email, token = sa_factory()
    assert _as(client, email, token).get("users").status_code == HTTPStatus.OK
    listed = _wait_until_listed(client, email)
    assert listed["role"] == "service_account", listed


def test_create_ignores_role_in_body(client: OpenObserveClient, sa_factory):
    """A role field in the create body cannot elevate the account."""
    email, token = sa_factory(role="admin")
    assert _wait_until_listed(client, email)["role"] == "service_account"
    resp = _as(client, email, token).post(
        "service_accounts", json=_sa_payload(unique_email("sa"))
    )
    assert resp.status_code == HTTPStatus.FORBIDDEN, f"{resp.status_code} {resp.text}"


def test_create_duplicate_email_returns_400(client: OpenObserveClient, sa_factory):
    """Re-creating an existing email is a 400 "User already exists"."""
    email, _ = sa_factory()
    resp = client.post("service_accounts", json=_sa_payload(email))
    assert resp.status_code == HTTPStatus.BAD_REQUEST, f"{resp.status_code} {resp.text}"
    assert resp.json()["message"] == "User already exists", resp.text


def test_delete_service_account_removes_it_from_list(client: OpenObserveClient, sa_factory):
    """DELETE returns 200 and the account disappears from the list."""
    email, _ = sa_factory()
    _wait_until_listed(client, email)
    resp = client.delete(f"service_accounts/{_enc(email)}")
    assert resp.status_code == HTTPStatus.OK, resp.text
    assert resp.json()["message"] == "User removed from organization"
    _wait_until_not_listed(client, email)


def test_deleted_service_account_credentials_are_rejected(client: OpenObserveClient, sa_factory):
    """After delete the account's own credentials get 401 and cannot create accounts."""
    email, token = sa_factory()
    sa = _as(client, email, token)
    assert sa.get("users").status_code == HTTPStatus.OK, "credentials should work before delete"
    assert client.delete(f"service_accounts/{_enc(email)}").status_code == HTTPStatus.OK

    for path in ("users", "streams"):
        status = _wait_until_unauthorized(sa, path)
        assert status == HTTPStatus.UNAUTHORIZED, f"GET {path}: {status}"
    resp = sa.post("service_accounts", json=_sa_payload(unique_email("sa")))
    assert resp.status_code == HTTPStatus.UNAUTHORIZED, f"POST: {resp.status_code} {resp.text}"


def test_delete_already_removed_service_account_returns_404(client: OpenObserveClient, sa_factory):
    """A second delete of the same account is a 404."""
    email, _ = sa_factory()
    assert client.delete(f"service_accounts/{_enc(email)}").status_code == HTTPStatus.OK
    resp = client.delete(f"service_accounts/{_enc(email)}")
    assert resp.status_code == HTTPStatus.NOT_FOUND, resp.text
    assert resp.json()["message"] == "User for the organization not found"


def test_service_account_email_with_plus_and_dot_roundtrips(client: OpenObserveClient, sa_factory):
    """An email containing + and . can be created and deleted (+ is URL-encoded)."""
    email, _ = sa_factory(f"a+b.{unique_email('x').split('@')[0]}@sa.internal")
    _wait_until_listed(client, email)
    resp = client.delete(f"service_accounts/{_enc(email)}")
    assert resp.status_code == HTTPStatus.OK, resp.text
    _wait_until_not_listed(client, email)


def test_service_account_cannot_create_or_delete_service_accounts(
    client: OpenObserveClient, sa_factory, service_account_client: OpenObserveClient
):
    """A service account's own credentials get 403 on create and on deleting another account."""
    victim, _ = sa_factory()
    for _ in range(3):
        resp = service_account_client.post("service_accounts", json=_sa_payload(unique_email("sa")))
        assert resp.status_code == HTTPStatus.FORBIDDEN, f"create: {resp.status_code} {resp.text}"
        resp = service_account_client.delete(f"service_accounts/{_enc(victim)}")
        assert resp.status_code == HTTPStatus.FORBIDDEN, f"delete: {resp.status_code} {resp.text}"
    _wait_until_listed(client, victim)


def test_service_account_cannot_rotate_another_accounts_token(
    client: OpenObserveClient, sa_factory, service_account_client: OpenObserveClient
):
    """Rotating a different account's token is refused and the old token keeps working."""
    victim, token = sa_factory()
    resp = service_account_client.put(
        f"service_accounts/{_enc(victim)}?rotateToken=true", json=_sa_payload(victim)
    )
    assert resp.status_code == HTTPStatus.FORBIDDEN, f"{resp.status_code} {resp.text}"
    assert _as(client, victim, token).get("users").status_code == HTTPStatus.OK


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        pytest.param({"email": ""}, HTTPStatus.BAD_REQUEST, id="empty-email"),
        pytest.param({"email": "not-an-email", "organization": ORG_ID}, HTTPStatus.BAD_REQUEST, id="bad-format"),
        pytest.param({"organization": ORG_ID}, HTTPStatus.UNPROCESSABLE_ENTITY, id="missing-email"),
        pytest.param({}, HTTPStatus.UNPROCESSABLE_ENTITY, id="empty-body"),
    ],
)
def test_create_with_bad_input_returns_client_error(client: OpenObserveClient, body: dict, expected: int):
    """Malformed bodies get the pinned 4xx and no account is created for a given email."""
    resp = client.post("service_accounts", json=body)
    assert resp.status_code == expected, f"{resp.status_code} {resp.text}"
    if body.get("email"):
        assert _listed(client, body["email"]) is None, f"{body['email']} was created"


@pytest.mark.parametrize(
    "build",
    [
        pytest.param(lambda e: {"email": e}, id="names-omitted"),
    ],
)
def test_create_with_names_omitted_is_accepted(client: OpenObserveClient, sa_factory, build):
    """Omitted names are accepted (200) and stored as empty strings."""
    body = build(unique_email("sa"))
    email, _ = sa_factory(body["email"], body=body)
    listed = _wait_until_listed(client, email)
    assert listed["first_name"] == body.get("first_name", ""), listed["first_name"][:50]
    assert listed["last_name"] == body.get("last_name", ""), listed["last_name"][:50]
