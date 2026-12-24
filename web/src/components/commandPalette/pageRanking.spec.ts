import { describe, expect, it } from "vitest";
import {
  BROWSE_ROW_CAP,
  foldText as paletteFold,
  MATCHED_ROW_CAP,
  intentTerm,
  isQuestion,
  matchesTopic,
  rankMatches,
  rowLimit,
} from "./pageRanking";

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const row = (
  id: string,
  name: string,
  extra: {
    leaf?: string;
    keywords?: string[];
    sections?: string[];
    table?: boolean;
    topics?: string[];
  } = {},
) => ({
  id,
  name,
  ...extra,
});
const ranked = (items: ReturnType<typeof row>[], query: string) =>
  rankMatches(items, query, fold).map((item) => item.id);

describe("rankMatches", () => {
  it("returns every row in its own order for an empty query", () => {
    const items = [row("b:", "B"), row("a:", "A")];
    expect(ranked(items, "  ")).toEqual(["b:", "a:"]);
  });

  it("orders exact, prefix, word start, substring, then keywords and id", () => {
    const items = [
      row("kw:", "Zeta", { keywords: ["alert"] }),
      row("sub:", "Reliability › Disalertable"),
      row("word:", "Reliability › All alerts"),
      row("prefix:", "Alerts › Scheduled"),
      row("exact:", "Reliability › Alert", { leaf: "Alert" }),
      row("idonly:", "Nothing", {}),
    ];
    expect(ranked([...items, row("alert:id", "Other")], "alert")).toEqual([
      "exact:",
      "prefix:",
      "word:",
      "sub:",
      "kw:",
      "alert:id",
    ]);
  });

  it("ranks a child name above a page that only shares the parent's name", () => {
    const items = [
      row("settings:", "Settings › Cipher Keys", { leaf: "Cipher Keys" }),
      row("quota:", "IAM › Quotas", { leaf: "Quotas" }),
      row("sets:", "Reliability › Settings", { leaf: "Settings" }),
    ];
    expect(ranked(items, "settings")).toEqual(["sets:", "settings:"]);
    expect(ranked(items, "quotas")).toEqual(["quota:"]);
  });

  it("ranks a rail child whose name starts a word with the query alongside the prefix rows, ahead of the table ones", () => {
    const items = [
      row("list:", "Reliability › All Alerts", { leaf: "All Alerts" }),
      row("tab:", "Alerts › Scheduled", { leaf: "Scheduled", table: true }),
      row("tabword:", "Reliability › Open Alerts", { leaf: "Open Alerts", table: true }),
    ];
    expect(ranked(items, "alert")).toEqual(["list:", "tab:", "tabword:"]);
  });

  it("puts a section's rail row ahead of its table rows and of a table row's same-named leaf", () => {
    const items = [
      row("list:", "Reliability › All Alerts", { leaf: "All Alerts", sections: ["Alerts"] }),
      row("calib:", "Alert Calibration › Settings", { leaf: "Settings", table: true }),
      row("tab:", "Alerts › Scheduled", { leaf: "Scheduled", sections: ["Alerts"], table: true }),
    ];
    expect(ranked(items, "alerts")).toEqual(["list:", "tab:"]);
    expect(ranked(items, "settings")).toEqual(["calib:"]);
  });

  it("ranks an exact leaf on a table row no better than a prefix, in table order", () => {
    const items = [
      row("pre:", "Reports › Settings page", { leaf: "Settings page", table: true }),
      row("leaf:", "Fleet › Settings", { leaf: "Settings", table: true }),
    ];
    expect(ranked(items, "settings")).toEqual(["pre:", "leaf:"]);
  });

  it("keeps table order within a tier", () => {
    const items = ["c", "a", "b"].map((letter) => row(`${letter}:`, `Settings › ${letter}`));
    expect(ranked(items, "settings")).toEqual(["c:", "a:", "b:"]);
  });

  it("matches several words in any order and ignores accents and case", () => {
    const items = [row("k:", "Settings › Cipher Keys"), row("o:", "Données")];
    expect(ranked(items, "keys cipher")).toEqual(["k:"]);
    expect(ranked(items, "donnees")).toEqual(["o:"]);
  });

  it("drops rows that match nowhere", () => {
    expect(ranked([row("a:", "Alpha")], "zzz")).toEqual([]);
  });

  it("caps a typed list at eight rows", () => {
    expect(MATCHED_ROW_CAP).toBe(8);
  });
});

describe("rowLimit", () => {
  const section = Array.from({ length: 12 }, (_, at) =>
    row(`s${at}:`, `Settings › Page ${at}`, { leaf: `Page ${at}`, sections: ["Settings"] }),
  );
  const noise = Array.from({ length: 6 }, (_, at) => row(`n${at}:`, `Alerts › Settings ${at}`));
  const items = [...section, ...noise];
  const limit = (query: string) =>
    rowLimit(rankMatches(items, query, fold), query, fold, MATCHED_ROW_CAP);

  it("keeps the browse cap for an empty query", () => {
    expect(limit("")).toBe(BROWSE_ROW_CAP);
  });

  it("lifts the cap to the whole section when the query is its title", () => {
    expect(limit("settings")).toBe(12);
  });

  it("keeps the matched cap for any other query", () => {
    expect(limit("page")).toBe(MATCHED_ROW_CAP);
    expect(limit("sett")).toBe(MATCHED_ROW_CAP);
  });

  it("keeps the matched cap for a typo, whose rows are not the section itself", () => {
    const alerts = Array.from({ length: 14 }, (_, at) => row(`a${at}:`, `Alerts › Rule ${at}`));
    const typo = rankMatches(alerts, "alrts", fold);
    expect(typo).toHaveLength(14);
    expect(rowLimit(typo, "alrts", fold, MATCHED_ROW_CAP)).toBe(MATCHED_ROW_CAP);
  });

  it("keeps the cap when a title matches fewer rows than the cap", () => {
    expect(rowLimit(rankMatches(section.slice(0, 3), "settings", fold), "settings", fold, 8)).toBe(
      8,
    );
  });
});

describe("topics", () => {
  const items = [
    row("sub:", "Reliability › Mcpish pages", { table: true }),
    row("host:", "IAM › MCP Server", { leaf: "MCP Server", table: true, topics: ["mcp"] }),
    row("tab:", "IAM › Policy", { leaf: "Policy", table: true, topics: ["mcp"] }),
    row("client:", "MCP Server › Cursor", { leaf: "Cursor", table: true, topics: ["mcp"] }),
    row("word:", "Settings › Mcp notes", { table: true }),
  ];

  it("ranks every row of the topic ahead of incidental matches, in table order", () => {
    expect(ranked(items, "mcp")).toEqual(["host:", "tab:", "client:", "sub:", "word:"]);
  });

  it("applies only when the query is exactly the topic", () => {
    expect(ranked(items, "mc")).toEqual(["host:", "client:", "sub:", "word:"]);
    expect(matchesTopic(items[2], "mcp", fold)).toBe(true);
    expect(matchesTopic(items[2], "mc", fold)).toBe(false);
    expect(matchesTopic(items[0], "mcp", fold)).toBe(false);
  });

  it("keeps an exact label ahead of the topic rows", () => {
    const withExact = [...items, row("exact:", "Mcp", { leaf: "Mcp" })];
    expect(ranked(withExact, "mcp")[0]).toBe("exact:");
  });

  it("lifts the row cap to cover every row of the topic", () => {
    const many = Array.from({ length: 14 }, (_, at) =>
      row(`o${at}:`, `MCP Server › Client ${at}`, { table: true, topics: ["mcp"] }),
    );
    const noise = Array.from({ length: 6 }, (_, at) => row(`n${at}:`, `Notes › Mcp ${at}`));
    const all = [...many, ...noise];
    expect(rowLimit(rankMatches(all, "mcp", fold), "mcp", fold, MATCHED_ROW_CAP)).toBe(14);
    expect(rowLimit(rankMatches(all, "mc", fold), "mc", fold, MATCHED_ROW_CAP)).toBe(
      MATCHED_ROW_CAP,
    );
  });
});

describe("typo tolerance", () => {
  const items = [
    row("dash:", "Dashboards"),
    row("add:", "New dashboard", { leaf: "New dashboard" }),
    row("alerts:", "Reliability › All Alerts", { leaf: "All Alerts" }),
    row("quota:", "IAM › Quotas", { leaf: "Quotas" }),
    row("k8s:", "Infra › Kubernetes", { leaf: "Kubernetes" }),
    row("mcp:", "IAM › MCP Server", { leaf: "MCP Server" }),
  ];

  it("finds a row one edit away when nothing matches normally", () => {
    expect(ranked(items, "dashbord")).toEqual(["dash:", "add:"]);
    expect(ranked(items, "allerts")).toEqual(["alerts:"]);
    expect(ranked(items, "quotaa")).toEqual(["quota:"]);
    expect(ranked(items, "kuberntes")).toEqual(["k8s:"]);
    expect(ranked(items, "alrets")).toEqual(["alerts:"]);
  });

  it("never applies when any row matches normally", () => {
    expect(ranked([...items, row("alter:", "Alter")], "alerts")).toEqual(["alerts:"]);
  });

  it("does not guess at two edits or at a query shorter than four letters", () => {
    expect(ranked(items, "dashbrd")).toEqual([]);
    expect(ranked(items, "mpc")).toEqual([]);
    expect(ranked(items, "qta")).toEqual([]);
  });

  it("takes an inserted or dropped letter only against a word of five letters or more", () => {
    const labelled = [row("cc:", "Data sources › Claude Code", { leaf: "Claude Code" })];
    expect(ranked(labelled, "codex")).toEqual([]);
    expect(ranked(labelled, "codx")).toEqual(["cc:"]);
  });

  it("matches a typo of one word of a longer query", () => {
    expect(ranked(items, "kuberntes infra")).toEqual(["k8s:"]);
  });
});

describe("intentTerm", () => {
  const term = (query: string) => intentTerm(query, fold);

  it("strips a leading verb that names an intent to create or connect", () => {
    for (const verb of ["add", "create", "new", "connect", "set up", "setup", "make"])
      expect(term(`${verb} mcp`), verb).toEqual({ term: "mcp", verb: true });
    expect(term("Connect Claude")).toEqual({ term: "claude", verb: true });
    expect(term("  create   a dashboard ")).toEqual({ term: "a dashboard", verb: true });
  });

  it("leaves a lone verb and a word that merely starts with one", () => {
    expect(term("add")).toEqual({ term: "add", verb: false });
    expect(term("address book")).toEqual({ term: "address book", verb: false });
    expect(term("newest")).toEqual({ term: "newest", verb: false });
    expect(term("set upgrade")).toEqual({ term: "set upgrade", verb: false });
  });
});

describe("isQuestion", () => {
  it("is true when a question word comes first", () => {
    for (const text of [
      "how do I send logs",
      "How to rotate a key",
      "why is my alert silent",
      "what is a stream",
      "where are my dashboards",
      "when does retention run",
      "can I export a report",
      "does this support otlp",
    ])
      expect(isQuestion(text), text).toBe(true);
  });

  it("is true for a yes-or-no or which-one question of two words or more", () => {
    for (const text of [
      "is my disk full",
      "are alerts firing",
      "was the deploy slow",
      "were any logs dropped",
      "which stream is largest",
      "whom do I ask",
      "whose alert is this",
      "should I enable sampling",
      "did ingestion stop",
      "will retention delete this",
      "would a pipeline help",
      "could this be a bug",
      "may I export",
      "might this lose data",
      "has the cluster scaled",
      "have any users logged in",
      "Is it down",
    ])
      expect(isQuestion(text), text).toBe(true);
  });

  it("is true for an instruction to the assistant of three words or more", () => {
    for (const text of [
      "show me the slowest traces",
      "tell me about my alerts",
      "explain this error rate",
      "list all failing pipelines",
      "find the noisy stream",
      "give me a summary",
      "help me write a query",
    ])
      expect(isQuestion(text), text).toBe(true);
  });

  it("is true for any text that ends in a question mark of any script", () => {
    for (const text of [
      "logs?",
      "slow dashboards ?",
      "disk usage?  ",
      "what's up?",
      "ログ容量？",
      "حجم السجلات؟",
      "who owns this dashboard?",
      "do alerts retry?",
      "who is on call?",
    ])
      expect(isQuestion(text), text).toBe(true);
  });

  it("reads whats without its apostrophe as what's", () => {
    for (const text of ["whats my error rate", "whats", "Whats up"])
      expect(isQuestion(text), text).toBe(true);
  });

  it("keeps who and do for a question mark, so a page search that starts with them stays a search", () => {
    for (const text of [
      "who is on call",
      "who owns this dashboard",
      "do not disturb",
      "do alerts retry",
      "who's on call",
    ])
      expect(isQuestion(text), text).toBe(false);
  });

  it("is false for a lone question mark of any script", () => {
    for (const text of ["？", "؟", " ؟ "]) expect(isQuestion(text), text).toBe(false);
  });

  it("is false for a one-word or two-word page search that starts with one of those words", () => {
    for (const text of [
      "is",
      "are",
      "show",
      "list",
      "find",
      "help",
      "who",
      "which",
      "do",
      "will",
      "have",
      "show logs",
      "list users",
      "find alerts",
      "give feedback",
      "users",
      "service accounts",
      "search history",
      "?",
      "  ?  ",
    ])
      expect(isQuestion(text), text).toBe(false);
  });

  it("is false for a name, a command or a word that merely starts like a question word", () => {
    for (const text of [
      "alerts",
      "send logs",
      "new dashboard x",
      "canvas",
      "however",
      "mcp server",
      "create a new dashboard",
      "add a new alert destination",
      "alerts that fire at night",
    ])
      expect(isQuestion(text), text).toBe(false);
  });
});

describe("fold", () => {
  it("reads separators as spaces and drops accents, case and edge spaces", () => {
    expect(paletteFold("  Alerts › Destinations ")).toBe("alerts destinations");
    for (const typed of [
      "alerts/destinations",
      "alerts\\destinations",
      "alerts-destinations",
      "alerts_destinations",
      "alerts:destinations",
      "alerts > destinations",
      "alerts \u2013 destinations",
      "alerts\u2014destinations",
      "alerts//destinations/",
    ])
      expect(paletteFold(typed), typed).toBe("alerts destinations");
    expect(paletteFold("Café")).toBe("cafe");
    expect(paletteFold("@autobot")).toBe("@autobot");
  });

  it("ranks a slashed or dashed query like the spaced one", () => {
    const items = [
      row("alertList:", "Alerts › All Alerts", { leaf: "All Alerts" }),
      row("alertDestinations:", "Alerts › Destinations", { leaf: "Destinations" }),
      row("alertTemplates:", "Alerts › Templates", { leaf: "Templates" }),
    ];
    const by = (query: string) => rankMatches(items, query, paletteFold).map((item) => item.id);
    expect(by("alerts destinations")[0]).toBe("alertDestinations:");
    for (const typed of ["alerts/destinations", "alerts-destinations", "alerts > destinations"])
      expect(by(typed), typed).toEqual(by("alerts destinations"));
    expect(by("alerts/")).toEqual(by("alerts"));
  });

  it("matches an id or keyword that holds a separator with or without it", () => {
    const items = [
      row("query_management:", "Settings › Queries", { keywords: ["api-key", "cancel query"] }),
      row("other:", "Other"),
    ];
    for (const typed of [
      "query_management",
      "query-management",
      "query management",
      "api-key",
      "api key",
    ])
      expect(
        rankMatches(items, typed, paletteFold).map((item) => item.id),
        typed,
      ).toEqual(["query_management:"]);
  });

  it("matches nothing for a query made only of separators", () => {
    expect(rankMatches([row("a:", "A")], " / - ", paletteFold)).toEqual([]);
    expect(rankMatches([row("a:", "A")], "  ", paletteFold)).toHaveLength(1);
  });
});
