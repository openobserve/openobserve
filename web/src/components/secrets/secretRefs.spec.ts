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
  defaultSelection,
  destinationLabel,
  headerLooksSecret,
  hostPortDestination,
  insertAt,
  refBlock,
  refErrorText,
  refusedFieldHelp,
  refusedFieldText,
  rowBlock,
  sentToText,
  splitRefs,
  urlDestination,
  urlPartAt,
  utf8Selection,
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

  it("checks hosts only once the destination is known", () => {
    const s = secretItem({ allowed_hosts: ["api.example.org"] });
    expect(rowBlock(s, null)).toBeNull();
    expect(rowBlock(s, dest)).toBe("hostMismatch");
    expect(rowBlock(secretItem({ allowed_hosts: ["hooks.example.com"] }), dest)).toBeNull();
  });

  it("matches a wildcard below the suffix only, and the default port", () => {
    expect(rowBlock(secretItem({ allowed_hosts: ["*.example.com"] }), dest)).toBeNull();
    const apex = urlDestination("https://example.com/")!;
    expect(rowBlock(secretItem({ allowed_hosts: ["*.example.com"] }), apex)).toBe("hostMismatch");
    const port = urlDestination("https://hooks.example.com:8443/")!;
    expect(rowBlock(secretItem({ allowed_hosts: ["hooks.example.com"] }), port)).toBe(
      "hostMismatch",
    );
  });

  it("names private-location-only and insecure destinations separately", () => {
    expect(rowBlock(secretItem({ allowed_hosts: ["location:eu-probe"] }), dest)).toBe(
      "privateLocation",
    );
    const http = urlDestination("http://hooks.example.com/")!;
    expect(rowBlock(secretItem({ allowed_hosts: ["hooks.example.com"] }), http)).toBe("insecure");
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

  it("inserts at the selection and moves the caret after the ref", () => {
    expect(insertAt("https://ops:@h/", { start: 12, end: 12 }, "{{secrets.p}}")).toEqual({
      value: "https://ops:{{secrets.p}}@h/",
      caret: 25,
    });
  });

  it("measures selections in UTF-8 bytes", () => {
    expect(utf8Selection("é Bearer x", { start: 2, end: 10 })).toEqual({ start: 3, end: 11 });
  });

  it("selects the token after an auth scheme, or the URL password", () => {
    expect(defaultSelection("Bearer sk_live_1", "text")).toEqual({ start: 7, end: 16 });
    expect(defaultSelection("https://u:pw@h.example.com/", "url")).toEqual({ start: 10, end: 12 });
    expect(defaultSelection("https://h.example.com/?k=1", "url")).toEqual({ start: 0, end: 26 });
  });

  it("offers Move only on credential-looking header values without a ref", () => {
    expect(headerLooksSecret("Authorization", "Bearer abc")).toBe(true);
    expect(headerLooksSecret("X-Trace", "Bearer abc")).toBe(true);
    expect(headerLooksSecret("Content-Type", "application/json")).toBe(false);
    expect(headerLooksSecret("Authorization", "Bearer {{secrets.k}}")).toBe(false);
  });

  it("maps server secret codes to field copy and leaves others alone", () => {
    expect(refErrorText(t, "use_denied")).toContain("permission");
    expect(refErrorText(t, "ref_typo")).toContain("{{secrets.NAME}}");
    expect(refErrorText(t, "something_else")).toBeNull();
  });
});

describe("non-URL destinations", () => {
  it("reads a bare host and port as a secure target whose label always names the port", () => {
    const ssh = hostPortDestination(" box.example.com ", 22)!;
    expect(ssh).toEqual({ host: "box.example.com", port: 22, secure: true, defaultPort: null });
    expect(destinationLabel(ssh)).toBe("box.example.com:22");
    expect(hostPortDestination("[::1]", 2222)?.host).toBe("::1");
  });

  it("has no destination while the host is missing or not bare", () => {
    expect(hostPortDestination("", 22)).toBeNull();
    expect(hostPortDestination("ssh://box", 22)).toBeNull();
    expect(hostPortDestination("box", 0)).toBeNull();
  });

  it("checks pins against host and port", () => {
    const ssh = hostPortDestination("box.example.com", 22)!;
    expect(rowBlock(secretItem({ allowed_hosts: ["box.example.com:22"] }), ssh)).toBeNull();
    expect(rowBlock(secretItem({ allowed_hosts: ["box.example.com"] }), ssh)).toBe("hostMismatch");
  });
});

describe("field copy helpers", () => {
  it("says where a value's refs go only when it holds one and the destination is known", () => {
    const dest = urlDestination("https://api.twilio.com")!;
    expect(sentToText(t, "{{secrets.tw}}", dest)).toBe("Uses tw. Sent only to api.twilio.com.");
    expect(sentToText(t, "/{{secrets.tw}}?k={{secrets.tw}}&p={{secrets.pw}}", dest)).toBe(
      "Uses tw, pw. Sent only to api.twilio.com.",
    );
    expect(sentToText(t, "plain", dest)).toBeUndefined();
    expect(sentToText(t, "{{secrets.tw}}", null)).toBeUndefined();
  });

  it("notes a refused field only while it holds a ref", () => {
    expect(refusedFieldText(t)).toBe("This field can't hold a secret.");
    expect(refusedFieldHelp(t, "xoxe-{{secrets.a}}")).toBe("This field can't hold a secret.");
    expect(refusedFieldHelp(t, "xoxe-1")).toBeUndefined();
    expect(refusedFieldHelp(t, undefined)).toBeUndefined();
  });
});
