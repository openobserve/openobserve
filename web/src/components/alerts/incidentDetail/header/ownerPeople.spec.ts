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
import { expect, it } from "vitest";
import { findPeople, orgPeople } from "./ownerPeople";

const users = [
  { email: "zoe@example.com", first_name: "Zoe", last_name: "Lin" },
  { email: "me@example.com", first_name: "Me" },
  { email: "bot@example.com" },
  { first_name: "No email" },
];

it("lists the other people by name, with the email where there is no name", () => {
  expect(orgPeople(users, "me@example.com")).toEqual([
    { email: "bot@example.com", name: "" },
    { email: "zoe@example.com", name: "Zoe Lin" },
  ]);
});

it("finds a person by name or email, in any case", () => {
  const people = orgPeople(users, "");
  expect(findPeople(people, " LIN ").map((p) => p.email)).toEqual(["zoe@example.com"]);
  expect(findPeople(people, "bot@")).toHaveLength(1);
  expect(findPeople(people, "")).toHaveLength(3);
});
