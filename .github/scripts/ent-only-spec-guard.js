#!/usr/bin/env node
// OSS only skips an ENT-only spec and the ENT crosscheck runs only overlay specs, so one left in
// ci_matrix.json runs nowhere. This fails the PR that lists one; tests: ent-only-spec-guard.test.js.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const MATRIX = "tests/ui-testing/ci-matrix/ci_matrix.json";
const ALLOWLIST = "tests/ui-testing/ci-matrix/ent_only_allowlist.json";
const TESTROOT = "tests/ui-testing/playwright-tests";
const MOVE_HINT = "ENT-only spec in the OSS matrix — move it to ci_matrix.ent.json (or split it)";
const ALLOW_KINDS = new Set(["mixed", "ent-ci-skips-too"]);
const USAGE = `usage: ent-only-spec-guard.js [--root <dir>] [--target-ref <git-ref> | --target-root <dir>]
  Scans every spec in ${MATRIX} under --root (default: cwd) for skips that fire on OSS but not ENT.
  The target tree (the PR's base) turns findings it already has into warnings.`;

const REGEX_AFTER = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const OPS = ["===", "!==", "...", "**=", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "**", "<<", ">>"];
const CONTROL_HEADS = new Set(["if", "while", "for", "with"]);
const SKIP_METHODS = new Set(["skip", "fixme"]);
const ENT_FLAG = /^(?:is_?|has_?)?(?:ent|enterprise)(?:_?(?:build|edition|mode|enabled|on))?$/i;
const OSS_FLAG = /^(?:is_?)?(?:oss|open_?source)(?:_?(?:build|edition|mode))?$/i;
const CLOUD_FLAG = /^(?:is_?)?cloud(?:_?(?:environment|env|build|mode))?$/i;
const RBAC_FLAG = /^(?:is_?)?rbac_?(?:enabled|on)$/i;
const EDITION_VAR = /^(?:o2_?)?(?:build_?type|edition|build|build_?edition)$/i;
const EDITION_VALUES = { enterprise: "enterprise", ent: "enterprise", opensource: "opensource", oss: "opensource", "open-source": "opensource", cloud: "cloud" };
const ENT_MSG = new RegExp(
  [
    String.raw`\benterprise(?:\s*(?:\/|\+|or|and)\s*cloud)?(?:\s*\+\s*[\w-]+)?[- ]only\b`,
    String.raw`\benterprise\s*\/\s*cloud\b`,
    String.raw`\benterprise[- ](?:feature|gated)`,
    String.raw`\bENT[- ]only\b`,
    String.raw`\bonly (?:on|in|with) (?:an? |the )?enterprise\b`,
    String.raw`\b(?:requires|needs) (?:an? |the )?enterprise\b`,
    String.raw`\bRBAC is off\b`,
    String.raw`\b(?:absent|missing|unavailable|not available|not supported|not present|hidden|not rendered)\b[^.;:]{0,40}?\b(?:in|on|from) (?:the |an? )?(?:OSS|open[- ]?source)\b`,
    String.raw`\(OSS(?: build| binary)?\)`,
    String.raw`\bskipping on OSS\b`,
  ].join("|"),
  "i",
);

const UNKNOWN = () => null;
const TRUE = () => true;
const negate = (ev) => (ed) => {
  const v = ev(ed);
  return v === null ? null : !v;
};

function tokenize(src) {
  const toks = [];
  let i = 0;
  let line = 1;
  const parens = [];
  const fail = (what) => {
    throw new Error(`line ${line}: ${what}`);
  };
  const regexAllowed = (list) => {
    const p = list[list.length - 1];
    if (!p) return true;
    if (p.type === "ident") return REGEX_AFTER.has(p.value);
    if (p.type !== "punct") return false;
    // `if (x) /re/` starts a regex; `(a) / 2` divides.
    if (p.value === ")") return p.closesControl === true;
    return !(p.value === "]" || p.value === "}");
  };
  const readQuoted = (q) => {
    const start = i++;
    let text = "";
    while (i < src.length && src[i] !== q) {
      if (src[i] === "\n") fail("unterminated string");
      if (src[i] === "\\") i++;
      if (src[i] === "\n") line++;
      text += src[i++];
    }
    if (i >= src.length) fail("unterminated string");
    i++;
    return { type: "str", text, start, end: i, line };
  };
  const readTemplate = () => {
    const start = i++;
    const tokLine = line;
    const parts = [];
    let text = "";
    const exprs = [];
    while (i < src.length && src[i] !== "`") {
      if (src[i] === "\\") {
        text += src[i + 1] || "";
        i += 2;
      } else if (src[i] === "$" && src[i + 1] === "{") {
        i += 2;
        parts.push(text);
        text = "";
        lex(exprs, true);
      } else {
        if (src[i] === "\n") line++;
        text += src[i++];
      }
    }
    if (i >= src.length) fail("unterminated template literal");
    i++;
    parts.push(text);
    return { type: "tmpl", text: parts.join(" "), exprs, start, end: i, line: tokLine };
  };
  const readRegex = () => {
    const start = i++;
    let inClass = false;
    while (i < src.length) {
      const c = src[i];
      if (c === "\n") return null;
      if (c === "\\") i++;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
      i++;
    }
    if (i >= src.length) return null;
    i++;
    while (i < src.length && /[a-z]/i.test(src[i])) i++;
    return { type: "regex", text: src.slice(start, i), start, end: i, line };
  };
  function lex(out, inTemplateExpr) {
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === "\n") {
        line++;
        i++;
      } else if (/\s/.test(c)) {
        i++;
      } else if (c === "/" && src[i + 1] === "/") {
        while (i < src.length && src[i] !== "\n") i++;
      } else if (c === "/" && src[i + 1] === "*") {
        const close = src.indexOf("*/", i + 2);
        if (close < 0) fail("unterminated block comment");
        line += (src.slice(i, close).match(/\n/g) || []).length;
        i = close + 2;
      } else if (c === "'" || c === '"') {
        out.push(readQuoted(c));
      } else if (c === "`") {
        out.push(readTemplate());
      } else if (/[A-Za-z_$]/.test(c)) {
        const start = i;
        while (i < src.length && /[\w$]/.test(src[i])) i++;
        out.push({ type: "ident", value: src.slice(start, i), start, end: i, line });
      } else if (/[0-9]/.test(c)) {
        const start = i;
        while (i < src.length && /[\w.]/.test(src[i])) i++;
        out.push({ type: "num", value: src.slice(start, i), start, end: i, line });
      } else {
        const start = i;
        const regex = c === "/" && regexAllowed(out) ? readRegex() : null;
        if (regex) {
          out.push(regex);
          continue;
        }
        i = start;
        const op = OPS.find((o) => src.startsWith(o, i)) || c;
        if (inTemplateExpr && op === "{") depth++;
        if (inTemplateExpr && op === "}" && depth-- === 0) {
          i++;
          return;
        }
        i += op.length;
        const tok = { type: "punct", value: op, start, end: i, line };
        if (op === "(") parens.push(isIdent(out[out.length - 1]) && CONTROL_HEADS.has(out[out.length - 1].value));
        if (op === ")") tok.closesControl = parens.pop() === true;
        out.push(tok);
      }
    }
    if (inTemplateExpr) fail("unterminated template expression");
  }
  lex(toks, false);
  return toks;
}

const isPunct = (t, v) => !!t && t.type === "punct" && t.value === v;
const isIdent = (t, v) => !!t && t.type === "ident" && (v === undefined || t.value === v);
const isText = (t) => !!t && (t.type === "str" || t.type === "tmpl");

function matchClose(toks, open) {
  let depth = 0;
  for (let k = open; k < toks.length; k++) {
    const t = toks[k];
    if (t.type !== "punct") continue;
    if ("([{".includes(t.value)) depth++;
    else if (")]}".includes(t.value) && --depth === 0) return k;
  }
  throw new Error(`line ${toks[open].line}: unbalanced "${toks[open].value}"`);
}

function splitArgs(toks) {
  const args = [];
  let cur = [];
  let depth = 0;
  for (const t of toks) {
    if (t.type === "punct" && "([{".includes(t.value)) depth++;
    if (t.type === "punct" && ")]}".includes(t.value)) depth--;
    if (depth === 0 && isPunct(t, ",")) {
      args.push(cur);
      cur = [];
    } else {
      cur.push(t);
    }
  }
  if (cur.length) args.push(cur);
  return args;
}

function skipCallAt(toks, k) {
  const t = toks[k];
  if (!isIdent(t) || isPunct(toks[k - 1], ".") || isPunct(toks[k - 1], "?.")) return null;
  let j;
  if (t.value === "testInfo") j = k + 1;
  else if (t.value !== "test") return null;
  else if (isPunct(toks[k + 1], ".") && isIdent(toks[k + 2], "describe") && isPunct(toks[k + 3], ".")) j = k + 3;
  else if (isIdent(toks[k + 2], "info") && isPunct(toks[k + 3], "(") && isPunct(toks[k + 4], ")")) j = k + 5;
  else j = k + 1;
  if (!isPunct(toks[j], ".") || !isIdent(toks[j + 1]) || !SKIP_METHODS.has(toks[j + 1].value)) return null;
  if (!isPunct(toks[j + 2], "(")) return null;
  return { start: k, open: j + 2, close: matchClose(toks, j + 2) };
}

function parseCondition(toks) {
  let k = 0;
  const peek = () => toks[k];
  const asBool = (node) => {
    if (node.kind === "bool") return node.ev;
    if (node.kind === "lit") return node.value ? TRUE : () => false;
    return UNKNOWN;
  };
  const combine = (a, b, isAnd) => (ed) => {
    const x = a(ed);
    const y = b(ed);
    if (x === !isAnd || y === !isAnd) return !isAnd;
    return x === null || y === null ? null : isAnd;
  };
  const flagAtom = (name) => {
    if (ENT_FLAG.test(name) || RBAC_FLAG.test(name)) return { kind: "bool", ev: (ed) => ed === "enterprise" };
    if (OSS_FLAG.test(name)) return { kind: "bool", ev: (ed) => ed === "opensource" };
    if (CLOUD_FLAG.test(name)) return { kind: "bool", ev: (ed) => ed === "cloud" };
    if (EDITION_VAR.test(name)) return { kind: "edition" };
    return { kind: "unknown" };
  };
  const postfix = (name) => {
    let last = name;
    let indexed = false;
    let consumed = false;
    for (;;) {
      const t = peek();
      if ((isPunct(t, ".") || isPunct(t, "?.")) && isIdent(toks[k + 1])) {
        last = toks[k + 1].value;
        indexed = false;
        k += 2;
      } else if (isPunct(t, "(") || isPunct(t, "[") || (isPunct(t, "?.") && (isPunct(toks[k + 1], "(") || isPunct(toks[k + 1], "[")))) {
        if (isPunct(t, "?.")) k++;
        indexed = indexed || isPunct(toks[k], "[");
        k = matchClose(toks, k) + 1;
      } else {
        break;
      }
      consumed = true;
    }
    if (name === null && !consumed) return null;
    return indexed || last === null ? { kind: "unknown" } : flagAtom(last);
  };
  const primary = () => {
    const t = toks[k++];
    if (!t) return { kind: "unknown" };
    if (isPunct(t, "(")) {
      const close = matchClose(toks, k - 1);
      const inner = parseCondition(toks.slice(k, close));
      k = close + 1;
      return postfix(null) || { kind: "bool", ev: inner };
    }
    if (isIdent(t, "true") || isIdent(t, "false")) return { kind: "bool", ev: () => t.value === "true" };
    if (isText(t)) return t.type === "tmpl" && t.exprs.length ? { kind: "unknown" } : { kind: "lit", value: t.text };
    if (isIdent(t)) return postfix(t.value);
    return { kind: "unknown" };
  };
  const unary = () => {
    const t = peek();
    if (isPunct(t, "!")) {
      k++;
      return { kind: "bool", ev: negate(asBool(unary())) };
    }
    if (isIdent(t, "await")) {
      k++;
      return unary();
    }
    if (isIdent(t, "typeof") || isPunct(t, "-") || isPunct(t, "+")) {
      k++;
      unary();
      return { kind: "unknown" };
    }
    return primary();
  };
  const compare = () => {
    const left = unary();
    const op = peek();
    if (!op || op.type !== "punct" || !["===", "!==", "==", "!="].includes(op.value)) return left;
    k++;
    const right = unary();
    const [ed, lit] = left.kind === "edition" ? [left, right] : [right, left];
    if (ed.kind !== "edition" || lit.kind !== "lit") return { kind: "unknown" };
    const want = EDITION_VALUES[lit.value.toLowerCase()];
    if (!want) return { kind: "unknown" };
    const eq = (e) => e === want;
    return { kind: "bool", ev: op.value.startsWith("!") ? negate(eq) : eq };
  };
  const chain = (next, op, isAnd) => {
    let ev = asBool(next());
    while (isPunct(peek(), op)) {
      k++;
      ev = combine(ev, asBool(next()), isAnd);
    }
    return ev;
  };
  const andExpr = () => ({ kind: "bool", ev: chain(compare, "&&", true) });
  try {
    const ev = chain(andExpr, "||", false);
    return k === toks.length ? ev : UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}

function stringConsts(toks) {
  const consts = new Map();
  for (let k = 0; k + 3 < toks.length; k++) {
    if (!["const", "let", "var"].includes(toks[k].value) || !isIdent(toks[k + 1]) || !isPunct(toks[k + 2], "=")) continue;
    const parts = [];
    let j = k + 3;
    while (isText(toks[j])) {
      parts.push(toks[j].text);
      j += isPunct(toks[j + 1], "+") ? 2 : 1;
    }
    if (parts.length) consts.set(toks[k + 1].value, parts.join(""));
  }
  return consts;
}

function messageOf(args, consts) {
  const parts = [];
  const visit = (list) => {
    for (const t of list) {
      if (isText(t)) parts.push(t.text);
      if (t.type === "tmpl") visit(t.exprs);
      if (isIdent(t) && consts.has(t.value)) parts.push(consts.get(t.value));
    }
  };
  args.forEach(visit);
  return parts.join(" ");
}

function isDeclaration(args) {
  if (args.length < 2 || args[0].length !== 1 || !isText(args[0][0])) return false;
  const last = args[args.length - 1];
  return isIdent(last[0], "function") || (isIdent(last[0], "async") && isIdent(last[1], "function")) || last.some((t) => isPunct(t, "=>"));
}

function classifyCall(src, toks, call, outerConds, consts) {
  const args = splitArgs(toks.slice(call.open + 1, call.close));
  if (isDeclaration(args)) return null;
  const single = args.length === 1 && args[0].length === 1;
  const constMsg = single && isIdent(args[0][0]) && consts.has(args[0][0].value);
  const condIsMessage = single && (isText(args[0][0]) || constMsg);
  const callCond = args.length === 0 || condIsMessage ? TRUE : parseCondition(args[0]);
  const msg = messageOf(condIsMessage ? args : args.slice(1), consts);
  const conds = [...outerConds, callCond];
  const at = (ed) => conds.reduce((acc, c) => {
    const v = c(ed);
    if (acc === false || v === false) return false;
    return acc === null || v === null ? null : true;
  }, true);
  const oss = at("opensource");
  const ent = at("enterprise");
  if (oss === false) return null;
  if (!(oss === true && ent === false) && !ENT_MSG.test(msg)) return null;
  const text = src.slice(toks[call.start].start, toks[call.close].end).replace(/\s+/g, " ");
  return { line: toks[call.start].line, text: text.length > 120 ? `${text.slice(0, 117)}...` : text };
}

function entMarkers(src) {
  const toks = tokenize(src);
  const consts = stringConsts(toks);
  const hits = [];
  const branch = (k, conds) => {
    if (isPunct(toks[k], "{")) {
      const close = matchClose(toks, k);
      walk(k + 1, close, conds);
      return close + 1;
    }
    let j = k;
    while (isIdent(toks[j], "return") || isIdent(toks[j], "await")) j++;
    const call = skipCallAt(toks, j);
    if (!call) return -1;
    const hit = classifyCall(src, toks, call, conds, consts);
    if (hit) hits.push(hit);
    return isPunct(toks[call.close + 1], ";") ? call.close + 2 : call.close + 1;
  };
  const ifChain = (k, conds) => {
    const negated = [];
    for (;;) {
      const close = matchClose(toks, k + 1);
      const cond = parseCondition(toks.slice(k + 2, close));
      const end = branch(close + 1, [...conds, ...negated, cond]);
      negated.push(negate(cond));
      if (end < 0) return close + 1;
      if (!isIdent(toks[end], "else")) return end;
      if (isIdent(toks[end + 1], "if") && isPunct(toks[end + 2], "(")) {
        k = end + 1;
        continue;
      }
      const elseEnd = branch(end + 1, [...conds, ...negated]);
      return elseEnd < 0 ? end + 1 : elseEnd;
    }
  };
  function walk(from, to, conds) {
    let k = from;
    while (k < to) {
      if (isIdent(toks[k], "if") && isPunct(toks[k + 1], "(") && !isPunct(toks[k - 1], ".")) {
        k = ifChain(k, conds);
        continue;
      }
      const call = skipCallAt(toks, k);
      if (!call) {
        k++;
        continue;
      }
      const hit = classifyCall(src, toks, call, conds, consts);
      if (hit) hits.push(hit);
      k = call.close + 1;
    }
  }
  walk(0, toks.length, []);
  return hits;
}

function fsTree(root) {
  return {
    label: root,
    read: (rel) => {
      const p = path.join(root, rel);
      return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
    },
  };
}

function gitTree(root, ref) {
  try {
    execFileSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: "ignore" });
  } catch {
    throw new Error(`target ref "${ref}" is not a commit in ${root}`);
  }
  return {
    label: ref,
    read: (rel) => {
      try {
        return execFileSync("git", ["-C", root, "show", `${ref}:${rel}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 });
      } catch {
        return null;
      }
    },
  };
}

function baseSpecs(tree) {
  const raw = tree.read(MATRIX);
  if (raw === null) return null;
  const specs = new Map();
  for (const shard of JSON.parse(raw)) {
    for (const file of shard.run_files || []) specs.set(`${shard.actual_folder}/${file}`, `${TESTROOT}/${shard.actual_folder}/${file}`);
  }
  return specs;
}

function loadAllowlist(tree, required) {
  const raw = tree.read(ALLOWLIST);
  if (raw === null) {
    if (required) throw new Error(`${ALLOWLIST} is missing`);
    return new Map();
  }
  const allow = new Map();
  for (const e of JSON.parse(raw).specs || []) {
    if (!required) {
      allow.set(e.spec, e);
      continue;
    }
    if (typeof e.spec !== "string" || !e.spec) throw new Error(`${ALLOWLIST}: an entry has no "spec"`);
    if (typeof e.reason !== "string" || !e.reason.trim()) throw new Error(`${ALLOWLIST}: ${e.spec} has no "reason"`);
    if (!ALLOW_KINDS.has(e.kind)) throw new Error(`${ALLOWLIST}: ${e.spec} has kind "${e.kind}", want one of ${[...ALLOW_KINDS].join(", ")}`);
    if (allow.has(e.spec)) throw new Error(`${ALLOWLIST}: ${e.spec} is listed twice`);
    allow.set(e.spec, e);
  }
  return allow;
}

function flaggedIn(tree, specs, only) {
  const out = new Map();
  const errors = [];
  for (const [spec, rel] of specs) {
    if (only && !only.has(spec)) continue;
    const src = tree.read(rel);
    if (src === null) {
      errors.push({ file: rel, msg: `${spec} is listed in ${MATRIX} but missing from the tree.` });
      continue;
    }
    try {
      const hits = entMarkers(src);
      if (hits.length) out.set(spec, hits);
    } catch (err) {
      errors.push({ file: rel, msg: `${spec}: could not scan (${err.message}).` });
    }
  }
  return { flagged: out, errors };
}

function check(prTree, targetTree) {
  const prSpecs = baseSpecs(prTree);
  if (prSpecs === null) throw new Error(`${MATRIX} is missing from ${prTree.label}`);
  const allow = loadAllowlist(prTree, true);
  const { flagged: pr, errors } = flaggedIn(prTree, prSpecs);
  const targetSpecs = (targetTree && baseSpecs(targetTree)) || new Map();
  const targetAllow = targetTree ? loadAllowlist(targetTree, false) : new Map();
  const wanted = new Set([...pr.keys(), ...allow.keys()]);
  const target = targetTree ? flaggedIn(targetTree, targetSpecs, wanted).flagged : new Map();
  const warnings = [];
  for (const [spec, hits] of pr) {
    if (allow.has(spec)) continue;
    const where = hits.slice(0, 3).map((h) => `line ${h.line}: ${h.text}`).join("; ");
    const entry = { file: prSpecs.get(spec), line: hits[0].line, title: MOVE_HINT };
    if (target.has(spec)) warnings.push({ ...entry, msg: `${spec}: ${MOVE_HINT}. The target branch already has it, so this PR is not blocked. Markers: ${where}` });
    else errors.push({ ...entry, msg: `${spec}: ${MOVE_HINT}, or add it to ${ALLOWLIST} with a reason if it mixes OSS and ENT tests. Markers: ${where}` });
  }
  for (const [spec, e] of allow) {
    if (pr.has(spec)) continue;
    const gone = prSpecs.has(spec) ? "no longer has an ENT-only skip" : `is no longer in ${MATRIX}`;
    const msg = `allowlisted ${spec} ${gone} — drop it from ${ALLOWLIST} (reason was: ${e.reason}).`;
    // Only the PR that made the entry stale must fix it; later PRs would otherwise inherit the red.
    const madeStaleHere = target.has(spec) || !targetAllow.has(spec);
    (madeStaleHere ? errors : warnings).push({ file: ALLOWLIST, title: "Stale ENT-only allowlist entry", msg });
  }
  return { errors, warnings, allowed: allow.size };
}

function annotate(level, f) {
  const props = [`file=${f.file}`, f.line ? `line=${f.line}` : null, f.title ? `title=${f.title}` : null].filter(Boolean).join(",");
  return `::${level} ${props}::${f.msg.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`;
}

function parseArgs(argv) {
  const keys = { "--root": "root", "--target-ref": "targetRef", "--target-root": "targetRoot" };
  const opts = { root: process.cwd() };
  for (let k = 0; k < argv.length; k += 2) {
    if (!keys[argv[k]] || argv[k + 1] === undefined) throw new Error(USAGE);
    opts[keys[argv[k]]] = argv[k + 1];
  }
  if (opts.targetRef && opts.targetRoot) throw new Error(USAGE);
  return opts;
}

function main(argv) {
  let result;
  try {
    const opts = parseArgs(argv);
    const target = opts.targetRef ? gitTree(opts.root, opts.targetRef) : opts.targetRoot ? fsTree(opts.targetRoot) : null;
    result = check(fsTree(opts.root), target);
  } catch (err) {
    process.stderr.write(`::error::ent-only-spec-guard: ${err.message}\n`);
    return 1;
  }
  for (const w of result.warnings) process.stderr.write(annotate("warning", w) + "\n");
  for (const e of result.errors) process.stderr.write(annotate("error", e) + "\n");
  process.stderr.write(`ENT-only spec guard: ${result.errors.length} error(s), ${result.warnings.length} warning(s), ${result.allowed} allowlisted.\n`);
  return result.errors.length ? 1 : 0;
}

module.exports = { ALLOWLIST, MATRIX, MOVE_HINT, check, entMarkers, fsTree, gitTree, main, tokenize };

if (require.main === module) process.exit(main(process.argv.slice(2)));
