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

import type { OnCallResponse, OnCallResponseEvent } from "@/ts/interfaces/oncall";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { rungStillRetrying, timelineSentence, type TimelineContext } from "@/utils/oncall";
import type { ActivityEntry } from "./activityTypes";

const SAME_ACK_US = 60_000_000;
/** How the engine words a step that reached nobody; `delivered: false` marks only a lost transport. */
const REACHED_NOBODY = /^(paged nobody|nobody matched|could not reach )/;

export interface PageRecord {
  response: Pick<OnCallResponse, "id" | "team_id">;
  events: OnCallResponseEvent[];
}

export interface OnCallActivityInput {
  t: TranslateFn;
  pages: readonly PageRecord[];
  teamNameFor: (teamId: string | null) => string;
  nameOf: (email: string) => string;
  /** The incident's own acknowledgements: one ack answers both, so its page line would repeat it. */
  acknowledged: readonly { by: string; at: number }[];
}

export const reachedNobody = (event: Pick<OnCallResponseEvent, "body" | "delivered">) =>
  event.delivered === false || REACHED_NOBODY.test(event.body.trim());

/** The pages an incident sent, and what came of them; the rest of a page's log stays on its own page. */
export function onCallActivity(input: OnCallActivityInput): ActivityEntry[] {
  const { t, pages, teamNameFor, nameOf, acknowledged } = input;
  const context: TimelineContext = {
    nameOf,
    teamNameOf: (id) => {
      const name = teamNameFor(id);
      return name === id ? null : name;
    },
  };
  const alreadyShown = (event: OnCallResponseEvent) =>
    acknowledged.some(
      (ack) => ack.by === event.actor && Math.abs(ack.at - event.at) <= SAME_ACK_US,
    );

  const entryOf = (
    { response, events }: PageRecord,
    event: OnCallResponseEvent,
    index: number,
  ): ActivityEntry | null => {
    const team = raw(teamNameFor(response.team_id));
    const what = timelineSentence(event, context, t);
    const base = {
      id: `page-${response.id}-${index}`,
      at: event.at,
      category: "paging" as const,
      text: t("alerts.incidents.v8.activity.teamLine", { team, what }),
    };
    const byPerson = (title: I18nText): ActivityEntry => ({
      ...base,
      look: "line",
      tone: "ok",
      icon: "call",
      title,
      actor: nameOf(event.actor),
      details: [t("alerts.incidents.v8.activity.byPerson", { who: raw(nameOf(event.actor)) })],
    });
    switch (event.kind) {
      case "page": {
        const failed = reachedNobody(event);
        const retrying = rungStillRetrying(event, events);
        return {
          ...base,
          look: "card",
          tone: failed ? "critical" : "info",
          icon: "call",
          title: failed
            ? t("alerts.incidents.v8.activity.pageNotDelivered")
            : t("alerts.incidents.v8.activity.pageSent"),
          details: retrying ? [t("oncall.rungReachedNobodyRetrying")] : undefined,
        };
      }
      case "exhausted":
        return {
          ...base,
          look: "card",
          tone: "critical",
          icon: "call",
          title: t("alerts.incidents.v8.activity.pageUnanswered"),
        };
      case "ack":
        return alreadyShown(event)
          ? null
          : byPerson(t("alerts.incidents.v8.activity.pageAcknowledged"));
      case "handoff":
        return byPerson(t("alerts.incidents.v8.activity.pageHandedOff"));
      default:
        return null;
    }
  };

  return pages.flatMap((page) =>
    page.events
      .map((event, index) => entryOf(page, event, index))
      .filter((entry): entry is ActivityEntry => entry !== null),
  );
}
