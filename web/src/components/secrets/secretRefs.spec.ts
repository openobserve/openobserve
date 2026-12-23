// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest";

import { secretItem, t } from "@/views/Secrets/secretStore.fixtures";
import {
  holdsOnlyRefs,
  insertAt,
  refBlock,
  refErrorText,
  refusedFieldHelp,
  refusedMessageText,
  refusedFieldText,
  rowBlock,
  secretRef,
  splitRefs,
  urlRefHelp,
  urlDestination,
  urlPartAt,
  usesText,
} from "./secretRefs";

const at = (url: string, marker = "|") => {
  const caret = url.indexOf(marker);
  return urlPartAt(url.replace(marker, ""), caret);
};

describe("urlPartAt", () => {
  it.each([
    ["https://ops:|@hooks.example.com/v1", "password"],
    ["https://ops:pa|ss@hooks.example.com/v1", "password"],
    ["https://o|ps:@hooks.example.com/v1", "username"],
    ["https://hooks.exa|mple.com/v1", "host"],
    ["https://hooks.example.com:84|43/v1", "host"],
    ["https://hooks.example.com|/v1", "host"],
    ["https://hooks.example.com/|v1", "path"],
    ["https://hooks.example.com/v1/|", "path"],
    ["https://hooks.example.com/v1?key=|", "queryValue"],
    ["https://hooks.example.com/v1?a=1&ke|y=2", "queryKey"],
    ["https://hooks.example.com/v1?a=1&key=|2", "queryValue"],
    ["https://hooks.example.com/v1#frag|", "fragment"],
    ["ht|tps://hooks.example.com/", "scheme"],
  ])("%s is %s", (url, part) => {
    expect(at(url)).toBe(part);
  });

  it("is null before the URL has a scheme", () => {
    expect(urlPartAt("hooks.example.com", 3)).toBeNull();
  });
});

describe("refBlock", () => {
  const url = "https://ops:@hooks.example.com/v1";

  it("allows the password slot and refuses the host", () => {
    expect(refBlock({ kind: "url", url, caret: url.indexOf("@") })).toBeNull();
    expect(refBlock({ kind: "url", url, caret: url.indexOf("hooks") + 2 })).toBe("slotRefused");
  });

  it("refuses refs when TLS verification is skipped or a Host header is set", () => {
    expect(refBlock({ kind: "text", url, skipTlsVerify: true })).toBe("skipTlsVerify");
    expect(refBlock({ kind: "text", url, headerNames: ["Host"] })).toBe("hostHeader");
    expect(refBlock({ kind: "text", url, headerNames: [":authority"] })).toBe("hostHeader");
  });

  it("refuses an http URL and asks for a URL before it has a scheme", () => {
    expect(refBlock({ kind: "url", url: "http://h.example.com/", caret: 21 })).toBe("insecure");
    expect(refBlock({ kind: "url", url: "", caret: 0 })).toBe("urlIncomplete");
  });

  it("lets a text slot take a ref anywhere", () => {
    expect(refBlock({ kind: "text", url: "" })).toBeNull();
  });
});

describe("rowBlock", () => {
  const dest = urlDestination("https://ops:@hooks.example.com/v1")!;

  it("disables a secret the caller can't use, whatever the destination", () => {
    expect(rowBlock(secretItem({ can_use: false }), null)).toBe("noUse");
  });

  it("refuses an http destination only once it is known", () => {
    expect(rowBlock(secretItem(), null)).toBeNull();
    expect(rowBlock(secretItem(), dest)).toBeNull();
    const http = urlDestination("http://hooks.example.com/")!;
    expect(rowBlock(secretItem(), http)).toBe("insecure");
  });
});

describe("text helpers", () => {
  it("splits refs out of text for the highlight", () => {
    expect(splitRefs("Bearer {{secrets.api_token}}!")).toEqual([
      { text: "Bearer " },
      { text: "{{secrets.api_token}}", ref: "api_token" },
      { text: "!" },
    ]);
    expect(splitRefs("{{ secrets.x }}")).toEqual([{ text: "{{ secrets.x }}" }]);
  });

  it("matches the server's holds_only_refs cases", () => {
    for (const text of [
      "{{secrets.KEY}}",
      " {{secrets.KEY}} ",
      "Bearer {{secrets.KEY}}",
      " Bearer {{secrets.KEY}} ",
      "{{secrets.A}} {{secrets.B}}",
    ])
      expect(holdsOnlyRefs(text), text).toBe(true);
    for (const text of [
      "",
      "sk-literal",
      "sk-literal {{secrets.KEY}}",
      "{{secrets.KEY}} sk-literal",
      "{{secrets.A}}:pw{{secrets.B}}",
      "Bearer sk-1 {{secrets.KEY}}",
      "LITERAL{{secrets.KEY}}",
      "Bearer{{secrets.KEY}}",
      "{{secret.KEY}}",
    ])
      expect(holdsOnlyRefs(text), text).toBe(false);
  });

  it("trims only what Rust's trim trims: U+0085 yes, U+FEFF no", () => {
    expect(holdsOnlyRefs("\u0085{{secrets.KEY}}\u0085")).toBe(true);
    expect(holdsOnlyRefs("Bearer\u3000{{secrets.KEY}}")).toBe(true);
    expect(holdsOnlyRefs("\ufeff{{secrets.KEY}}")).toBe(false);
    expect(holdsOnlyRefs("{{secrets.KEY}}\ufeff")).toBe(false);
    expect(holdsOnlyRefs("Bearer\ufeff{{secrets.KEY}}")).toBe(false);
  });

  it("inserts at the selection and moves the caret after the ref", () => {
    expect(insertAt("https://ops:@h/", { start: 12, end: 12 }, "{{secrets.p}}")).toEqual({
      value: "https://ops:{{secrets.p}}@h/",
      caret: 25,
    });
  });

  it("writes a ref with the name upper-cased, as the server matches it", () => {
    expect(secretRef("pd_key")).toBe("{{secrets.PD_KEY}}");
  });

  it("maps server secret codes to field copy and leaves others alone", () => {
    expect(refErrorText(t, "use_denied")).toContain("permission");
    expect(refErrorText(t, "ref_typo")).toContain("{{secrets.NAME}}");
    expect(refErrorText(t, "ref_follows_redirects")).toContain("Follow redirects");
    expect(refErrorText(t, "something_else")).toBeNull();
  });

  it.each([
    ["secret_name_ambiguous", "differ only in case"],
    ["authz_unavailable", "Permissions couldn't be checked"],
    ["fetch_failed:unavailable", "couldn't be reached"],
    ["fetch_failed:throttled", "couldn't be reached"],
    ["fetch_failed:denied", "couldn't be read"],
    ["fetch_failed:missing", "couldn't be read"],
    ["fetch_failed:invalid", "couldn't be read"],
  ])("gives the ref refusal %s its own copy, never the raw code", (code, copy) => {
    expect(refErrorText(t, code)).toContain(copy);
    expect(refusedMessageText(t, `Secret ref refused: ${code}`)).toContain(copy);
  });

  it("maps a Slack settings refusal message to field copy, leaving other messages alone", () => {
    expect(refusedMessageText(t, "Secret ref refused: ref_not_allowed")).toBe(
      "Only the client secret can come from the secret store.",
    );
    expect(refusedMessageText(t, "Secret ref refused: use_denied")).toContain("permission");
    expect(refusedMessageText(t, "Slack said no")).toBeNull();
    expect(refusedMessageText(t, null)).toBeNull();
  });
});

describe("field copy helpers", () => {
  it("names the secrets a value uses, matching names without case", () => {
    const known = new Set(["TW", "PW"]);
    expect(usesText(t, "{{secrets.tw}}", known)).toBe("Uses TW.");
    expect(usesText(t, "/{{secrets.tw}}?k={{secrets.TW}}&p={{secrets.pw}}", known)).toBe(
      "Uses TW, PW.",
    );
    expect(usesText(t, "plain", known)).toBeUndefined();
  });

  it("says nothing for a ref to a secret the loaded list does not hold", () => {
    expect(usesText(t, "Bearer {{secrets.DOES_NOT_EXIST}}", new Set(["TW"]))).toBeUndefined();
    expect(usesText(t, "{{secrets.tw}}&{{secrets.gone}}", new Set(["TW"]))).toBeUndefined();
    expect(usesText(t, "{{secrets.tw}}", null)).toBeUndefined();
  });

  it("says redirects are not followed without tying it to secrets, naming them once known", () => {
    expect(urlRefHelp(t, "https://h/{{secrets.tw}}", new Set(["TW"]))).toBe(
      "Uses TW. Redirects are not followed.",
    );
    expect(urlRefHelp(t, "https://h/{{secrets.tw}}", null)).toBe("Redirects are not followed.");
    expect(urlRefHelp(t, "https://h/plain", new Set(["TW"]))).toBeUndefined();
  });

  it("notes a refused field only while it holds a ref", () => {
    expect(refusedFieldText(t)).toBe("This field can't hold a secret.");
    expect(refusedFieldHelp(t, "xoxe-{{secrets.a}}")).toBe("This field can't hold a secret.");
    expect(refusedFieldHelp(t, "xoxe-1")).toBeUndefined();
    expect(refusedFieldHelp(t, undefined)).toBeUndefined();
  });
});
