"""A realtime alert sends once per silence window, not once per ingest request that beats the silence (#17700)."""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor

from helpers.webhook_sink import WebhookSink
from support.client import OpenObserveClient
from support.factories import unique_name
from support.wait import wait_until

BURST = 8
SETTLE_SECS = 10


def test_a_burst_of_matching_requests_sends_one_notification(
    client: OpenObserveClient, webhook_sink: WebhookSink, temp_stream_name: str
):
    template, destination = unique_name("rt_once_tpl"), unique_name("rt_once_dest")
    path = unique_name("rt_once")
    alert_id = None
    try:
        resp = client.post(
            "alerts/templates", json={"name": template, "body": '{"alert":"{alert_name}"}', "type": "http", "title": ""}
        )
        assert resp.status_code == 200, resp.text
        resp = client.post(
            "alerts/destinations",
            json={
                "name": destination,
                "url": webhook_sink.url(path),
                "method": "post",
                "template": template,
                "type": "http",
                "headers": {},
            },
        )
        assert resp.status_code == 200, resp.text
        seed = client.post(f"{temp_stream_name}/_json", json=[{"level": "seed"}])
        assert seed.status_code == 200, seed.text
        resp = client.post(
            "alerts?folder=default",
            prefix="api/v2/",
            json={
                "name": unique_name("rt_once_alert"),
                "stream_type": "logs",
                "stream_name": temp_stream_name,
                "is_real_time": True,
                "query_condition": {
                    "type": "custom",
                    "conditions": [{"column": "level", "operator": "=", "value": "error", "type": None, "id": "c1"}],
                },
                "trigger_condition": {
                    "period": 10,
                    "operator": ">=",
                    "threshold": 1,
                    "silence": 5,
                    "frequency": 1,
                    "frequency_type": "minutes",
                },
                "destinations": [destination],
                "enabled": True,
            },
        )
        assert resp.status_code == 200, resp.text
        alert_id = resp.json()["id"]

        def burst() -> bool:
            def one(_: int) -> int:
                record = {"_timestamp": int(time.time() * 1_000_000), "level": "error"}
                return client.post(f"{temp_stream_name}/_json", json=[record]).status_code

            with ThreadPoolExecutor(max_workers=BURST) as pool:
                assert set(pool.map(one, range(BURST))) == {200}
            # A request that lands before the new alert reaches the ingest cache cannot fire it, so burst until one does.
            return bool(webhook_sink.deliveries(path))

        wait_until(burst, timeout=90, interval=3, msg="first realtime notification")
        # Absence of a second send cannot be polled for, so hold one fixed window after the first.
        time.sleep(SETTLE_SECS)
        sent = webhook_sink.deliveries(path)
        assert len(sent) == 1, f"{len(sent)} notifications inside one silence window: {[d.body for d in sent]}"
    finally:
        if alert_id:
            client.delete(f"alerts/{alert_id}?folder=default", prefix="api/v2/")
        client.delete(f"alerts/destinations/{destination}")
        client.delete(f"alerts/templates/{template}")
