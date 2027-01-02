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

/** A chart tooltip's HTML with every series row read as "name : value", whatever columns draw it. */
export const tooltipText = (html: unknown): string => {
  const box = document.createElement("div");
  box.innerHTML = String(html ?? "");
  for (const row of box.querySelectorAll("span.inline-flex")) {
    const cells = [...row.children].map((cell) => cell.innerHTML);
    const [name, value] = cells.splice(-2);
    row.outerHTML = `${cells.length ? `${cells[0]} ` : ""}${name} : ${value}`;
  }
  return box.innerHTML.replaceAll("<br>", "<br/>");
};
