import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { candidateKeys, classify, probeKey, rotate, selectKey } from "../select-key.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "select-key.mjs");
const OK = "sk-ant-ok1";
const OK2 = "sk-ant-ok2";
const CREDIT = "sk-ant-credit";
const WORKSPACE_CAP = "sk-ant-workspace-cap";
const PAYMENT = "sk-ant-payment";
const SPEND_CAP = "sk-ant-spend-cap";
const BAD = "sk-ant-unauthorized";
const LIMITED = "sk-ant-limited";
const DOWN = "sk-ant-down";
const SLOW = "sk-ant-slow";
const OTHER_400 = "sk-ant-bad-request";
const TOPUP = "sk-ant-topup";

const SECRET_MESSAGE = "Your credit balance is too low to access the Anthropic API.";
const RESPONSES = {
  [OK]: [200],
  [OK2]: [200],
  [CREDIT]: [400, { type: "invalid_request_error", message: SECRET_MESSAGE }],
  [WORKSPACE_CAP]: [400, { type: "invalid_request_error", message: "You have reached your specified workspace API usage limits." }],
  [PAYMENT]: [402, { type: "billing_error", message: "payment required" }],
  [SPEND_CAP]: [429, { type: "rate_limit_error", message: "spend limit", details: { error_code: "enforced_spend_limit_reached" } }],
  [BAD]: [401, { type: "authentication_error", message: "invalid x-api-key" }],
  [LIMITED]: [429, { type: "rate_limit_error", message: "slow down" }],
  [DOWN]: [503, { type: "overloaded_error", message: "overloaded" }],
  [OTHER_400]: [400, { type: "invalid_request_error", message: "model not found" }],
};

const seen = [];
let server;
let base;

before(async () => {
  server = createServer((req, res) => {
    const key = req.headers["x-api-key"];
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      seen.push({ key, url: req.url, version: req.headers["anthropic-version"], body: JSON.parse(body || "{}") });
      if (key === SLOW) return setTimeout(() => { res.writeHead(200); res.end("{}"); }, 2000);
      const [status, error] = RESPONSES[key] ?? [403, { type: "permission_error", message: "no" }];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(error ? { type: "error", error } : { id: "msg" }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections?.();
  server.close();
});

const run = (secrets, runId = "0") => {
  const envFile = join(mkdtempSync(join(tmpdir(), "select-key-")), "env");
  writeFileSync(envFile, "");
  return new Promise(resolve => {
    execFile(process.execPath, [SCRIPT], {
      env: { PATH: process.env.PATH, ...secrets, GITHUB_ENV: envFile, GITHUB_RUN_ID: runId, ANT_API_BASE: base },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr, env: readFileSync(envFile, "utf-8") }));
  });
};

const pick = (secrets, extra = {}) => {
  const logs = [];
  return selectKey({ secrets, runId: "0", base, timeoutMs: 100, log: l => logs.push(l), ...extra }).then(r => ({ ...r, logs }));
};

test("candidateKeys filters by suffix case-insensitively, sorts and ignores other secrets", () => {
  const keys = candidateKeys({ ZED_ANT_REVIEW_KEY: OK, harsh_ant_review_key: OK2, GITHUB_TOKEN: "ghs_x", OTHER_KEY: OK, EMPTY_ANT_REVIEW_KEY: "", ANT_REVIEW_KEY_OLD: OK });
  assert.deepEqual(keys.map(k => k.name), ["ZED_ANT_REVIEW_KEY", "harsh_ant_review_key"].sort());
});

test("candidateKeys skips a value that is not key-shaped, with a log line naming only the secret", () => {
  const logs = [];
  const keys = candidateKeys({ A_ANT_REVIEW_KEY: "sk-ant-ok\nEVIL=1", B_ANT_REVIEW_KEY: "not-a-key", C_ANT_REVIEW_KEY: OK }, l => logs.push(l));
  assert.deepEqual(keys.map(k => k.name), ["C_ANT_REVIEW_KEY"]);
  assert.equal(logs.length, 2);
  assert.ok(logs.every(l => !l.includes("EVIL") && !l.includes("not-a-key")));
});

test("candidateKeys trims surrounding whitespace so a pasted trailing newline still counts", () => {
  const keys = candidateKeys({ A_ANT_REVIEW_KEY: `${OK}\n`, B_ANT_REVIEW_KEY: `  ${OK2}  `, C_ANT_REVIEW_KEY: "  \n" });
  assert.deepEqual(keys, [{ name: "A_ANT_REVIEW_KEY", value: OK }, { name: "B_ANT_REVIEW_KEY", value: OK2 }]);
});

test("rotate starts at run id modulo the list length", () => {
  assert.deepEqual(rotate(["a", "b", "c"], "0"), ["a", "b", "c"]);
  assert.deepEqual(rotate(["a", "b", "c"], "4"), ["b", "c", "a"]);
  assert.deepEqual(rotate(["a", "b", "c"], "5"), ["c", "a", "b"]);
  assert.deepEqual(rotate(["a", "b", "c"], undefined, () => 0.99), ["c", "a", "b"]);
  assert.deepEqual(rotate([], "3"), []);
});

test("classify maps statuses and error bodies to ok, dry, transient and invalid", () => {
  assert.equal(classify(200), "ok");
  assert.equal(classify(402), "dry");
  assert.equal(classify(400, { message: SECRET_MESSAGE }), "dry");
  assert.equal(classify(400, { message: "You have reached your specified API usage limits" }), "dry");
  assert.equal(classify(429, { details: { error_code: "enforced_spend_limit_reached" } }), "dry");
  assert.equal(classify(429, { message: "slow down" }), "transient");
  assert.equal(classify(500), "transient");
  assert.equal(classify(529), "transient");
  assert.equal(classify("timeout"), "transient");
  assert.equal(classify("network"), "transient");
  assert.equal(classify(401), "invalid");
  assert.equal(classify(403), "invalid");
  assert.equal(classify(400, { message: "model not found" }), "invalid");
  assert.equal(classify(404), "invalid");
});

test("probeKey sends the expected request and classifies the response", async () => {
  seen.length = 0;
  assert.deepEqual(await probeKey(OK, { base, model: "m1" }), { kind: "ok", status: 200 });
  assert.equal(seen[0].url, "/v1/messages");
  assert.equal(seen[0].version, "2023-06-01");
  assert.deepEqual(seen[0].body, { model: "m1", max_tokens: 1, messages: [{ role: "user", content: "ping" }] });
  assert.deepEqual(await probeKey(CREDIT, { base }), { kind: "dry", status: 400 });
  assert.deepEqual(await probeKey(WORKSPACE_CAP, { base }), { kind: "dry", status: 400 });
  assert.deepEqual(await probeKey(PAYMENT, { base }), { kind: "dry", status: 402 });
  assert.deepEqual(await probeKey(SPEND_CAP, { base }), { kind: "dry", status: 429 });
  assert.deepEqual(await probeKey(LIMITED, { base }), { kind: "transient", status: 429 });
  assert.deepEqual(await probeKey(DOWN, { base }), { kind: "transient", status: 503 });
  assert.deepEqual(await probeKey(BAD, { base }), { kind: "invalid", status: 401 });
  assert.deepEqual(await probeKey(OTHER_400, { base }), { kind: "invalid", status: 400 });
});

test("probeKey reports a timeout and a network failure as transient", async () => {
  assert.deepEqual(await probeKey(SLOW, { base, timeoutMs: 100 }), { kind: "transient", status: "timeout" });
  assert.deepEqual(await probeKey(OK, { base: "http://127.0.0.1:1" }), { kind: "transient", status: "network" });
});

test("selectKey skips dry, invalid and transient keys while a healthy one exists, and never logs the error message", async () => {
  const picked = await pick({ A_ANT_REVIEW_KEY: CREDIT, B_ANT_REVIEW_KEY: PAYMENT, C_ANT_REVIEW_KEY: SPEND_CAP, D_ANT_REVIEW_KEY: BAD, E_ANT_REVIEW_KEY: DOWN, F_ANT_REVIEW_KEY: SLOW, G_ANT_REVIEW_KEY: OK });
  assert.equal(picked.name, "G_ANT_REVIEW_KEY");
  assert.equal(picked.index, 7);
  assert.deepEqual(picked.logs, [
    "A_ANT_REVIEW_KEY: out of credit (HTTP 400)",
    "B_ANT_REVIEW_KEY: out of credit (HTTP 402)",
    "C_ANT_REVIEW_KEY: out of credit (HTTP 429)",
    "D_ANT_REVIEW_KEY: invalid key (HTTP 401)",
    "E_ANT_REVIEW_KEY: rate limited or unavailable (HTTP 503)",
    "F_ANT_REVIEW_KEY: rate limited or unavailable (timeout)",
  ]);
});

test("selectKey falls back to the first transient key when no key probes healthy", async () => {
  const picked = await pick({ A_ANT_REVIEW_KEY: CREDIT, B_ANT_REVIEW_KEY: LIMITED, C_ANT_REVIEW_KEY: DOWN });
  assert.equal(picked.name, "B_ANT_REVIEW_KEY");
  assert.equal(picked.value, LIMITED);
  assert.match(picked.logs.at(-1), /no key probed healthy, using B_ANT_REVIEW_KEY: probe was transient/);
});

test("a dry key rejoins the pool once it is topped up", async () => {
  const secrets = { A_ANT_REVIEW_KEY: TOPUP, B_ANT_REVIEW_KEY: OK };
  RESPONSES[TOPUP] = RESPONSES[CREDIT];
  try {
    assert.equal((await pick(secrets)).name, "B_ANT_REVIEW_KEY");
    RESPONSES[TOPUP] = [200];
    assert.equal((await pick(secrets)).name, "A_ANT_REVIEW_KEY");
  } finally {
    delete RESPONSES[TOPUP];
  }
});

test("script skips an out-of-credit key, masks first and writes one env line", async () => {
  const { code, stdout, env } = await run({ HARSH_ANT_REVIEW_KEY: CREDIT, MOSARAF_ANT_REVIEW_KEY: OK, GITHUB_TOKEN: "ghs_x" });
  assert.equal(code, 0);
  assert.equal(env, `ANTHROPIC_REVIEW_API_KEY=${OK}\n`);
  assert.match(stdout, /HARSH_ANT_REVIEW_KEY: out of credit \(HTTP 400\)/);
  const mask = stdout.indexOf(`::add-mask::${OK}`);
  const selected = stdout.indexOf("Selected MOSARAF_ANT_REVIEW_KEY (2 of 2 candidates)");
  assert.ok(mask >= 0 && selected > mask);
  assert.equal(stdout.split(OK).length - 1, 1, "the key value appears only in the mask command");
  assert.ok(!stdout.includes(CREDIT));
  assert.ok(!stdout.includes(SECRET_MESSAGE));
});

test("script spreads runs across keys by run id", async () => {
  const secrets = { A_ANT_REVIEW_KEY: OK, B_ANT_REVIEW_KEY: OK2 };
  assert.equal((await run(secrets, "10")).env, `ANTHROPIC_REVIEW_API_KEY=${OK}\n`);
  assert.equal((await run(secrets, "11")).env, `ANTHROPIC_REVIEW_API_KEY=${OK2}\n`);
});

test("script fails when every key is dry or invalid, separating the two, without printing a key value", async () => {
  const { code, stdout, stderr, env } = await run({ A_ANT_REVIEW_KEY: CREDIT, B_ANT_REVIEW_KEY: SPEND_CAP, C_ANT_REVIEW_KEY: BAD, D_ANT_REVIEW_KEY: "bogus" });
  assert.notEqual(code, 0);
  assert.equal(env, "");
  const out = stdout + stderr;
  assert.match(out, /2 keys out of credit \(they are re-checked on every run and rejoin once topped up\): A_ANT_REVIEW_KEY, B_ANT_REVIEW_KEY/);
  assert.match(out, /invalid keys: C_ANT_REVIEW_KEY \(HTTP 401\)/);
  for (const value of [CREDIT, SPEND_CAP, BAD, "bogus", "sk-ant", SECRET_MESSAGE]) assert.ok(!out.includes(value), `leaked ${value}`);
});

test("script fails when no candidate secret exists", async () => {
  const { code, stderr, env } = await run({ GITHUB_TOKEN: "ghs_x", USAGE_KEY: OK });
  assert.notEqual(code, 0);
  assert.equal(env, "");
  assert.match(stderr, /no \*_ANT_REVIEW_KEY secret in the ai-review environment/);
});
