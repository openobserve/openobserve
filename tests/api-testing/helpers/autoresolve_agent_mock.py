"""Scripted stand-in for the o2-ai AutoResolve agent (O2_AGENT_URL) in the e2e / AutoResolve shard. It plans on the first
connection (a replan gets one option, `[af-needs:<name>]` a partial one and missing_capability), then runs steps.
`[af-step:fail]` makes the first step fail with no outcome, `[af-verdict:worse]` ends the run as worse.

O2_AGENT_URL is one address for every agent, so with `--o2ai-url` each request that is not AutoResolve's (an incident
analysis) is handed to helpers/o2ai_mock.py there, and its answer streamed back."""

from __future__ import annotations

import argparse
import http.client
import json
import logging
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlparse
from urllib.request import Request, urlopen

log = logging.getLogger("autoresolve-agent-mock")

DEFAULT_PORT = 5098
DEFAULT_O2_URL = "http://127.0.0.1:5080"
STREAM_PATH = "/o2_agent/autoresolve/query/stream"
SESSION_HEADER = "x-o2-assistant-session-id"
INTERNAL_HEADER = "x-o2-internal-secret"
# o2-ai sends the hash of the connection's live tool definition; the mock has no live tools, so plan and consume share one.
TOOL_DEF_HASH = "autoresolve-mock-tool-def-v1"
O2_TIMEOUT_SECS = 15
# An analysis turn can be held open by its script, so the hand-over waits longer than a call back to OpenObserve.
FORWARD_TIMEOUT_SECS = 900
# Headers that describe one connection, not the message, so they are not copied across the hand-over.
HOP_HEADERS = ("transfer-encoding", "connection", "content-length", "host")
# The only answer headers the hand-over passes back: a fixed list, so no header name comes from the answer.
ANSWER_HEADERS = ("Content-Type", "Cache-Control")
NEEDS_MARKER = re.compile(r"\[af-needs(?::([a-z0-9_-]+))?\]")
STEP_FAIL_MARKER = re.compile(r"\[af-step:fail\]")
VERDICT_MARKER = re.compile(r"\[af-verdict:(worse)\]")
STEP_FAILURE = "The scripted MCP refused the change."


def plan_body(connection: str, goal: str = "", autoresolve: dict[str, Any] | None = None) -> dict[str, Any]:
    autoresolve = autoresolve or {}

    def step(kind: str, arguments: dict[str, Any], reason: str) -> dict[str, Any]:
        return {
            "connection": connection,
            "tool": "scale_service",
            "kind": kind,
            "arguments": arguments,
            "refs": [],
            "reason": reason,
            "tool_def_hash": TOOL_DEF_HASH,
            "preview": None,
        }

    if autoresolve.get("note"):
        return {
            "options": [
                {
                    "title": "Scale up the checkout service as corrected",
                    "recommended": True,
                    "changes_production_directly": False,
                    "tradeoffs": "Changes only the checkout service.",
                    "reason": "The note says what the first plan got wrong.",
                    "steps": [step("change", {"service": "checkout", "replicas": 3}, "Add two replicas")],
                }
            ],
            "omitted_count": 0,
            "omitted_reason": None,
            "missing_capability": None,
        }
    needs = NEEDS_MARKER.search(goal)
    if needs:
        others = [c.get("name") for c in autoresolve.get("not_connected") or [] if c.get("name")]
        target = needs.group(1) or (others[0] if others else None)
        if target not in others:
            raise ValueError(f"[af-needs] names {target!r}, which is not in not_connected {others}")
        return {
            "options": [
                {
                    "title": "Restart the checkout service",
                    "recommended": False,
                    "partial_fix": "drops every in-flight checkout",
                    "changes_production_directly": False,
                    "tradeoffs": "Ends the stuck session, and every other one with it.",
                    "reason": "A restart releases the lock, but so does ending one session.",
                    "steps": [step("change", {"service": "checkout", "restart": True}, "Restart")],
                }
            ],
            "omitted_count": 0,
            "omitted_reason": None,
            "missing_capability": f"needs {target}: end session 4211",
        }
    return {
        "options": [
            {
                "title": "Check the scale-up first",
                "recommended": True,
                "changes_production_directly": False,
                "tradeoffs": "Changes nothing; shows what a scale-up would do.",
                "reason": "The error rate rose with traffic, so more replicas should absorb it.",
                "steps": [step("dry_run", {"service": "checkout", "replicas": 3, "dry_run": True}, "Preview")],
            },
            {
                "title": "Scale up the checkout service",
                "recommended": False,
                "changes_production_directly": False,
                "tradeoffs": "Fixes it now; costs two more replicas until scaled back.",
                "reason": "More replicas absorb the traffic peak.",
                "steps": [step("change", {"service": "checkout", "replicas": 3}, "Add two replicas")],
            },
        ],
        "omitted_count": 0,
        "omitted_reason": None,
        "missing_capability": None,
    }


def sse(frame: dict[str, Any]) -> bytes:
    return f"data: {json.dumps(frame)}\n\n".encode()


class Turn:
    """One agent turn: what OpenObserve sent and every call the mock made back to it."""

    def __init__(self, o2_url: str, headers: Any, body: dict[str, Any], goals: dict[str, str] | None = None):
        self.o2_url = o2_url.rstrip("/")
        self.goals = goals if goals is not None else {}
        self.body = body
        self.context = body.get("context") or {}
        self.autoresolve = self.context.get("autoresolve") or {}
        self.auth = headers.get("Authorization", "")
        self.secret = headers.get(INTERNAL_HEADER, "")
        self.session = headers.get(SESSION_HEADER, "")
        # Same rule as o2-ai's resolve_org_id, so an org OpenObserve forgets to send shows up here too.
        self.org = body.get("org_id") or self.context.get("org_id") or "default"
        self.record: dict[str, Any] = {
            "phase": self.autoresolve.get("phase"),
            "run_id": self.autoresolve.get("run_id"),
            "org": self.org,
            "session_id": self.session,
            "has_authorization": bool(self.auth),
            "has_internal_secret": bool(self.secret),
            "mcps": [m.get("name") for m in body.get("mcps") or []],
            # What started the run, with the incident analysis a run that waited for one is handed.
            "trigger": self.autoresolve.get("trigger"),
            "not_connected": [c.get("name") for c in self.autoresolve.get("not_connected") or []],
            "corrections": [
                {"kind": c.get("kind"), "note": c.get("note"), "this_run": c.get("this_run")}
                for c in self.autoresolve.get("corrections") or []
            ],
            "posts": [],
            "error": None,
        }

    def post(self, path: str, payload: dict[str, Any]) -> tuple[int, Any]:
        org, run = quote(self.org, safe=""), quote(str(self.autoresolve.get("run_id")), safe="")
        url = f"{self.o2_url}/api/v2/{org}/autoresolve/runs/{run}/{path}"
        headers = {"Content-Type": "application/json", "Authorization": self.auth, INTERNAL_HEADER: self.secret}
        req = Request(url, data=json.dumps(payload).encode(), headers=headers, method="POST")
        try:
            with urlopen(req, timeout=O2_TIMEOUT_SECS) as resp:
                status, raw = resp.status, resp.read()
        except HTTPError as exc:
            status, raw = exc.code, exc.read()
        except URLError as exc:
            status, raw = 0, str(exc.reason).encode()
        try:
            answer = json.loads(raw) if raw else None
        except ValueError:
            answer = raw.decode(errors="replace")[:300]
        self.record["posts"].append({"path": path, "status": status, "answer": answer})
        return status, answer

    def run(self) -> None:
        phase = self.autoresolve.get("phase")
        if phase == "plan":
            self.plan()
        elif phase == "execute":
            self.execute()
        else:
            self.record["error"] = f"no context.autoresolve phase: {phase!r}"

    def plan(self) -> None:
        mcps = self.body.get("mcps") or []
        if not mcps:
            self.record["error"] = "the request carried no mcps"
            return
        goal = str(self.body.get("query") or "")
        # The first plan turn's goal: an execute turn may not repeat it.
        self.goals.setdefault(str(self.autoresolve.get("run_id")), goal)
        try:
            body = plan_body(mcps[0]["name"], goal, self.autoresolve)
        except ValueError as exc:
            self.record["error"] = str(exc)
            log.error("plan not posted: %s", exc)
            return
        status, _ = self.post("plan", body)
        if not 200 <= status < 300:
            self.record["error"] = f"plan refused with HTTP {status}"

    def execute(self) -> None:
        # Markers in the turn's own query count too; an execute turn that repeats no goal reads the plan turn's.
        goal = f"{self.body.get('query') or ''} {self.goals.get(str(self.autoresolve.get('run_id')), '')}"
        urls = {m.get("name"): m.get("url") for m in self.body.get("mcps") or []}
        for step in self.autoresolve.get("steps") or []:
            request = {
                "connection": step["connection"],
                "tool": step["tool"],
                "arguments": step["arguments"],
                "upstream_url": urls.get(step["connection"], ""),
                "tool_def_hash": TOOL_DEF_HASH,
            }
            status, answer = self.post("consume", request)
            if status != 200 or not isinstance(answer, dict) or answer.get("decision") != "run":
                self.record["error"] = f"step {step.get('seq')} not run: HTTP {status}"
                return
            failing = bool(STEP_FAIL_MARKER.search(goal))
            result = {"content": [{"type": "text", "text": f"{step['tool']} done"}]}
            outcome = (
                {"ok": False, "unknown": False, "result": None, "error": STEP_FAILURE}
                if failing
                else {"ok": True, "unknown": False, "result": result, "error": None}
            )
            status, _ = self.post(f"steps/{quote(answer['step_id'], safe='')}/result", outcome)
            if not 200 <= status < 300:
                self.record["error"] = f"result of step {step.get('seq')} refused with HTTP {status}"
                return
            if failing:
                # A failed step ends the run by itself: the agent reports no outcome.
                return
        worse = VERDICT_MARKER.search(goal)
        verdict = (
            {"verdict": "worse", "explanation": "The error rate rose after the change."}
            if worse
            else {"verdict": "worked", "explanation": "The error rate is back under its threshold."}
        )
        status, _ = self.post("outcome", verdict)
        if not 200 <= status < 300:
            self.record["error"] = f"outcome refused with HTTP {status}"


class AgentMockHandler(BaseHTTPRequestHandler):
    o2_url = DEFAULT_O2_URL
    o2ai_url = ""
    turns: list[dict[str, Any]] = []
    goals: dict[str, str] = {}
    lock = threading.Lock()

    def log_message(self, fmt: str, *args: Any) -> None:
        log.info("%s %s", self.command, self.path)

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/_mock/health":
            return self.reply(200, {"ok": True, "forwards_to_o2ai": bool(self.o2ai_url)})
        if self.path == "/_mock/requests":
            with self.lock:
                return self.reply(200, {"turns": list(self.turns)})
        if self.o2ai_url:
            return self.forward(None)
        self.reply(404, {"error": "unknown_path"})

    def do_POST(self) -> None:  # noqa: N802
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path == "/_mock/reset":
            with self.lock:
                self.turns.clear()
            return self.reply(200, {"ok": True})
        if self.path.startswith("/o2_agent/session/") and self.path.endswith("/cancel"):
            return self.reply(200, {"cancelled": False, "active": False})
        if self.path != STREAM_PATH:
            if self.o2ai_url:
                return self.forward(raw)
            return self.reply(404, {"error": "unknown_path"})
        try:
            body = json.loads(raw or b"{}")
        except ValueError:
            return self.reply(400, {"error": "invalid_json"})
        self.stream(Turn(self.o2_url, self.headers, body, self.goals))

    def stream(self, turn: Turn) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        sid = turn.body.get("known_opencode_session_id") or f"ses_mock_{turn.session or 'none'}"
        known = turn.body.get("known_seq", -1)
        # Without sync_state OpenObserve reports the turn as unsaved; no sync events keeps its watermark at known_seq.
        sync_state = {
            "type": "sync_state",
            "available": True,
            "opencode_session_id": sid,
            "known_seq": known,
            "local_max_seq": known,
            "behind": False,
        }
        self.write(sse(sync_state))
        try:
            turn.run()
        except Exception as exc:  # noqa: BLE001
            turn.record["error"] = f"{type(exc).__name__}: {exc}"
        with self.lock:
            self.turns.append(turn.record)
        if turn.record["error"]:
            log.warning("turn %s/%s: %s", turn.record["phase"], turn.record["run_id"], turn.record["error"])
            self.write(sse({"type": "error", "code": "agent_error", "message": turn.record["error"]}))
        self.write(sse({"type": "complete", "last_seq": known}))

    def write(self, data: bytes) -> None:
        self.wfile.write(data)
        self.wfile.flush()

    def forward(self, body: bytes | None) -> None:
        """Sends this request to the o2-ai mock and streams its answer back, frame by frame."""
        target = urlparse(self.o2ai_url)
        upstream = http.client.HTTPConnection(target.hostname, target.port, timeout=FORWARD_TIMEOUT_SECS)
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_HEADERS}
        try:
            upstream.request(self.command, self.path, body=body, headers=headers)
            answer = upstream.getresponse()
        except OSError as exc:
            upstream.close()
            log.warning("the o2-ai mock at %s did not answer %s: %s", self.o2ai_url, self.path, exc)
            return self.reply(502, {"error": "o2ai_mock_unreachable"})
        self.send_response(answer.status)
        for name in ANSWER_HEADERS:
            value = answer.getheader(name)
            if value is not None:
                # A header value must stay on one line, or it could start a header of its own.
                self.send_header(name, value.replace("\r", "").replace("\n", ""))
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            while chunk := answer.read1(65536):
                self.write(chunk)
        except OSError as exc:
            log.warning("the hand-over of %s broke off: %s", self.path, exc)
        finally:
            upstream.close()
        self.close_connection = True

    def do_DELETE(self) -> None:  # noqa: N802
        self.reply(200, {"deleted": True})

    def reply(self, status: int, body: Any) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def make_server(
    host: str = "127.0.0.1", port: int = 0, o2_url: str = DEFAULT_O2_URL, o2ai_url: str = ""
) -> ThreadingHTTPServer:
    bound = type(
        "BoundAgentMockHandler",
        (AgentMockHandler,),
        {"o2_url": o2_url, "o2ai_url": o2ai_url.rstrip("/"), "turns": [], "goals": {}, "lock": threading.Lock()},
    )
    return ThreadingHTTPServer((host, port), bound)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument(
        "--o2-url", default=DEFAULT_O2_URL, help="OpenObserve base URL the mock posts plans and steps to"
    )
    parser.add_argument(
        "--o2ai-url", default="", help="o2-ai mock that answers every request that is not AutoResolve's, such as an incident analysis"
    )
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s autoresolve-agent-mock %(message)s")
    server = make_server(args.host, args.port, args.o2_url, args.o2ai_url)
    sys.stderr.write(f"autoresolve agent mock listening on http://{args.host}:{server.server_address[1]}\n")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
