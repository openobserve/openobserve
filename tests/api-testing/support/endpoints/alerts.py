"""Alerts (v2) endpoint wrappers."""
from __future__ import annotations

from typing import Any

import requests


class AlertsAPI:
    """Wraps the /api/v2/{org}/alerts surface plus templates/destinations under /api/{org}/alerts/."""

    def __init__(self, client): self.c = client

    # ----- alerts (v2) -----

    def list(self, *, org: str | None = None) -> list[dict[str, Any]]:
        r = self.c.get("alerts", prefix="api/v2/", org=org, raise_for_status=True)
        return r.json().get("list", [])

    def create(self, payload: dict[str, Any], *, org: str | None = None) -> dict[str, Any]:
        r = self.c.post("alerts", prefix="api/v2/", json=payload, org=org, raise_for_status=True)
        return r.json()

    def get(self, alert_id: str, *, org: str | None = None) -> requests.Response:
        return self.c.get(f"alerts/{alert_id}", prefix="api/v2/", org=org)

    def delete(self, alert_id: str, *, org: str | None = None) -> requests.Response:
        return self.c.delete(f"alerts/{alert_id}", prefix="api/v2/", org=org)

    def create_in_folder(
        self, payload: dict[str, Any], *, folder: str = "default", org: str | None = None
    ) -> requests.Response:
        """POST /api/v2/{org}/alerts?folder= without raising, so a refusal's status can be asserted."""
        return self.c.post("alerts", prefix="api/v2/", params={"folder": folder}, json=payload, org=org)

    def list_for_stream(self, stream_name: str, *, stream_type: str = "logs", org: str | None = None) -> list[dict]:
        """The alerts in the org that read `stream_name`, across every folder."""
        r = self.c.get(
            "alerts",
            prefix="api/v2/",
            params={"stream_type": stream_type, "stream_name": stream_name, "page_size": 1000},
            org=org,
            raise_for_status=True,
        )
        # The list also returns composites, which have no stream; keep only exact stream matches.
        return [
            a
            for a in r.json().get("list", [])
            if a.get("stream_name") == stream_name and a.get("stream_type") == stream_type
        ]

    def evaluate(
        self,
        body: dict[str, Any],
        *,
        folder: str | None = None,
        org: str | None = None,
        timeout: float = 90.0,
    ) -> requests.Response:
        """POST /api/v2/{org}/alerts/evaluate: dry-runs an unsaved alert; the server deadline is 60 s."""
        params = {"folder": folder} if folder else None
        return self.c.post("alerts/evaluate", prefix="api/v2/", params=params, json=body, org=org, timeout=timeout)

    def library_suggestions(
        self,
        *,
        stream_type: str | None = None,
        stream_name: str | None = None,
        alert_type: str | None = None,
        limit: int | None = None,
        org: str | None = None,
        timeout: float = 120.0,
    ) -> requests.Response:
        """GET /api/{org}/alerts/library/suggestions; a param left None is not sent.
        The first call on a node downloads and indexes the whole library, hence the long timeout."""
        params = {
            k: v
            for k, v in {
                "stream_type": stream_type,
                "stream_name": stream_name,
                "alert_type": alert_type,
                "limit": limit,
            }.items()
            if v is not None
        }
        return self.c.get("alerts/library/suggestions", params=params, org=org, timeout=timeout)

    # ----- templates -----

    def create_template(self, payload: dict[str, Any], *, org: str | None = None) -> requests.Response:
        return self.c.post("alerts/templates", json=payload, org=org, raise_for_status=True)

    def delete_template(self, name: str, *, org: str | None = None) -> requests.Response:
        return self.c.delete(f"alerts/templates/{name}", org=org)

    # ----- destinations -----

    def create_destination(self, payload: dict[str, Any], *, org: str | None = None) -> requests.Response:
        return self.c.post("alerts/destinations", json=payload, org=org, raise_for_status=True)

    def get_destination(self, name: str, *, org: str | None = None) -> requests.Response:
        return self.c.get(f"alerts/destinations/{name}", org=org)

    def delete_destination(self, name: str, *, org: str | None = None) -> requests.Response:
        return self.c.delete(f"alerts/destinations/{name}", org=org)

    def send_test_notification(self, payload: dict[str, Any], *, org: str | None = None) -> requests.Response:
        """POST /api/{org}/alerts/destinations/test: the server sends one request to the given target."""
        return self.c.post("alerts/destinations/test", json=payload, org=org)
