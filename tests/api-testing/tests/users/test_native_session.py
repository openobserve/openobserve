"""Native sign-in sessions: the cookie carries a server session id, and ending it is honoured."""

from __future__ import annotations

import base64
import json
import os
import re

import requests

from support.client import OpenObserveClient
from support.factories import user_payload
from support.wait import wait_until


def _sign_in(base_url: str, email: str, password: str) -> str:
    """Signs in on a fresh session and returns its `auth_tokens` cookie value."""
    session = requests.Session()
    resp = session.post(f"{base_url}auth/login", json={"name": email, "password": password}, timeout=30)
    assert resp.status_code == 200, f"sign-in failed: {resp.status_code} {resp.text}"
    cookie = session.cookies.get("auth_tokens")
    assert cookie, "sign-in sets the auth cookie"
    return cookie


def _streams_status(base_url: str, org: str, cookie: str) -> int:
    resp = requests.get(
        f"{base_url}api/{org}/streams",
        headers={"Cookie": f"auth_tokens={cookie}", "Connection": "close"},
        timeout=30,
    )
    return resp.status_code


def test_the_cookie_holds_no_password_and_logout_ends_the_session(client: OpenObserveClient):
    password = os.environ["ZO_ROOT_USER_PASSWORD"]
    cookie = _sign_in(client.base_url, client.email, password)
    decoded = base64.b64decode(cookie).decode()
    # Native session ids are 26 random bytes, URL-safe base64 without padding.
    assert re.fullmatch(r"session [A-Za-z0-9_-]{35}", json.loads(decoded)["access_token"])
    assert password not in decoded
    assert _streams_status(client.base_url, client.org, cookie) == 200

    logout = requests.get(f"{client.base_url}config/logout", headers={"Cookie": f"auth_tokens={cookie}"}, timeout=30)
    assert logout.status_code == 200, f"logout failed: {logout.status_code} {logout.text}"
    assert _streams_status(client.base_url, client.org, cookie) == 401, "a signed-out cookie is refused"


def test_deleting_a_member_ends_its_live_session(client: OpenObserveClient, temp_user_email: str):
    payload = user_payload(email=temp_user_email, role="admin")
    created = client.users.create(payload)
    assert created.status_code == 200, f"create failed: {created.status_code} {created.text}"
    cookie = _sign_in(client.base_url, temp_user_email, payload["password"])
    assert _streams_status(client.base_url, client.org, cookie) == 200, "baseline: the session works"

    deleted = client.users.delete(temp_user_email)
    assert deleted.status_code == 200, f"delete failed: {deleted.status_code} {deleted.text}"
    wait_until(
        lambda: _streams_status(client.base_url, client.org, cookie) == 401,
        timeout=15,
        msg="the deleted member's session is refused on its next request",
    )
