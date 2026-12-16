"""Time-ordered row searches served from cached time cells return what the uncached search does (#17655)."""

from __future__ import annotations

import os
import shutil
import socket
import subprocess
import time
from collections.abc import Generator
from pathlib import Path
from typing import IO, Any

import pytest
import requests

from support.sse import read_sse_frames
from support.wait import wait_until

REPO_ROOT = Path(__file__).resolve().parents[4]
BINARY = Path(os.environ.get("O2_BINARY", REPO_ROOT / "target" / "debug" / "openobserve"))
STARTUP_TIMEOUT = 120
STREAM = "rows_cache_cells"
MINUTE = 60_000_000
HOUR = 60 * MINUTE
ROWS = 240


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _Server:
    def __init__(self, data_dir: Path, log_path: Path):
        self.http_port, self.grpc_port = _free_port(), _free_port()
        self.base = f"http://127.0.0.1:{self.http_port}"
        self.auth = (os.environ["ZO_ROOT_USER_EMAIL"], os.environ["ZO_ROOT_USER_PASSWORD"])
        self.data_dir, self.log_path = data_dir, log_path
        self.proc: subprocess.Popen | None = None
        self.log: IO[bytes] | None = None

    def start(self, **env_overrides: str) -> None:
        env = {k: v for k, v in os.environ.items() if not k.startswith(("ZO_", "O2_"))}
        env.update(
            {
                "ZO_ROOT_USER_EMAIL": self.auth[0],
                "ZO_ROOT_USER_PASSWORD": self.auth[1],
                "ZO_HTTP_PORT": str(self.http_port),
                "ZO_GRPC_PORT": str(self.grpc_port),
                "ZO_DATA_DIR": str(self.data_dir),
                "ZO_TELEMETRY": "false",
                **env_overrides,
            }
        )
        self.log = open(self.log_path, "ab")
        # cwd is the data dir so a repo-root .env is never picked up.
        self.proc = subprocess.Popen(
            [str(BINARY)], cwd=self.data_dir, env=env, stdout=self.log, stderr=subprocess.STDOUT
        )
        wait_until(self._healthy, timeout=STARTUP_TIMEOUT, interval=1, msg=f"server did not start: {self.log_tail()}")

    def _healthy(self) -> bool:
        assert self.proc is not None
        assert self.proc.poll() is None, f"server exited: {self.log_tail()}"
        try:
            return requests.get(f"{self.base}/healthz", timeout=2).status_code == 200
        except requests.RequestException:
            return False

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        if self.log:
            self.log.close()
            self.log = None

    def log_tail(self) -> str:
        return self.log_path.read_text(errors="replace")[-3000:]

    def post(self, path: str, **kw: Any) -> requests.Response:
        return requests.post(f"{self.base}/api/default/{path}", auth=self.auth, timeout=60, **kw)


@pytest.fixture
def server(tmp_path: Path) -> Generator[_Server, None, None]:
    assert BINARY.exists(), f"openobserve binary not found at {BINARY}; set O2_BINARY"
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    srv = _Server(data_dir, tmp_path / "openobserve.log")
    yield srv
    srv.stop()
    shutil.rmtree(data_dir, ignore_errors=True)


def _rows(server: _Server, window: tuple[int, int], size: int, use_cache: bool) -> tuple[list[int], list[int]]:
    """(row ids newest first, each partition's result_cache_ratio) of one `_search_stream` call."""
    body = {
        "query": {
            "sql": f'SELECT * FROM "{STREAM}" ORDER BY _timestamp DESC',
            "start_time": window[0],
            "end_time": window[1],
            "from": 0,
            "size": size,
        }
    }
    params = {"type": "logs", "search_type": "ui", "use_cache": str(use_cache).lower()}
    resp = server.post("_search_stream", params=params, json=body)
    assert resp.status_code == 200, resp.text[:500]
    frames = read_sse_frames(resp)
    assert not [d for e, d in frames if e == "error"], frames
    ids = [h["k"] for e, d in frames if e == "search_response_hits" for h in d.get("hits", [])]
    ratios = [d["results"].get("result_cache_ratio", 0) for e, d in frames if e == "search_response_metadata"]
    return ids, ratios


def test_rows_from_cached_cells_equal_the_uncached_rows(server: _Server):
    """openobserve#17655: time-ordered rows now come from cached time cells, and must match a fresh search."""
    # A cell is cached only once older than the ingest window, so rows are seeded under 48 h and read under 1 h.
    server.start(ZO_INGEST_ALLOWED_UPTO="48")
    seed_start = (int(time.time()) * 1_000_000 - 3 * HOUR) // MINUTE * MINUTE
    rows = [{"_timestamp": seed_start + k * MINUTE // 2, "k": k} for k in range(ROWS)]
    resp = server.post(f"{STREAM}/_json", json=rows)
    assert resp.status_code == 200, resp.text
    assert resp.json()["status"][0]["successful"] == ROWS, resp.text
    server.stop()

    # A 1 h ingest window lets every cell that ended over an hour ago be cached; files leave the WAL quickly.
    server.start(ZO_INGEST_ALLOWED_UPTO="1", ZO_MAX_FILE_RETENTION_TIME="10", ZO_FILE_PUSH_INTERVAL="2")
    now = int(time.time()) * 1_000_000
    window = (seed_start + 10 * MINUTE, now - 75 * MINUTE)

    # Size and partition bounds pick the cells, so each window primes its own before the cached read is compared.
    for size, shift in ((100, 0), (500, 0), (100, 2 * MINUTE), (100, -7 * MINUTE)):
        shifted = (window[0] + shift, window[1] + shift)
        wait_until(
            lambda w=shifted, n=size: 100 in _rows(server, w, n, True)[1],
            timeout=90,
            interval=2,
            msg=f"size {size} shift {shift}: the row cache never served a cell",
        )
        cached, ratios = _rows(server, shifted, size, True)
        assert 100 in ratios, f"size {size} shift {shift}: no partition was served from cached cells: {ratios}"
        fresh, _ = _rows(server, shifted, size, False)
        assert fresh, f"size {size} shift {shift}: the uncached search found nothing"
        assert cached == fresh, f"size {size} shift {shift}: cached {cached[:10]}... != uncached {fresh[:10]}..."
