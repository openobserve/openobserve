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

import { describe, expect, it, vi } from "vitest";

import { useGreeting } from "./useGreeting";

vi.mock("@/types/i18n", () => ({ useI18nTyped: () => ({ t: (key: string) => key }) }));

describe("useGreeting", () => {
  it("names the user by the SSO given name when there is one", () => {
    const { displayName } = useGreeting(
      () => "rc.ops@example.com",
      () => " Harsh ",
    );
    expect(displayName.value).toBe("Harsh");
  });

  it("falls back to the email's local part when the given name is empty", () => {
    expect(
      useGreeting(
        () => "rc.ops@example.com",
        () => "",
      ).displayName.value,
    ).toBe("Rc");
    expect(useGreeting(() => "ada@example.com").displayName.value).toBe("Ada");
  });
});
