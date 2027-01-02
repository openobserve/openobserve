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

/** One person who can own an incident. */
export interface OwnerPerson {
  email: string;
  /** Empty when the account has no name. */
  name: string;
}

interface OrgUser {
  email?: string;
  first_name?: string;
  last_name?: string;
}

/** The org's people except the viewer, who has an entry of their own, by name. */
export function orgPeople(users: readonly OrgUser[], me: string): OwnerPerson[] {
  return users
    .flatMap((user) =>
      user.email && user.email !== me
        ? [
            {
              email: user.email,
              name: [user.first_name, user.last_name].filter(Boolean).join(" ").trim(),
            },
          ]
        : [],
    )
    .sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email));
}

export function findPeople(people: readonly OwnerPerson[], query: string): OwnerPerson[] {
  const text = query.trim().toLowerCase();
  return people.filter((person) => `${person.name} ${person.email}`.toLowerCase().includes(text));
}
