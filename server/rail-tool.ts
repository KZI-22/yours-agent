/**
 * `rail_tickets` tool: read-only 12306 availability queries for the chat agent.
 *
 * The model picks stations, date, optional filters and a limit; the endpoint,
 * cookies, station cache and row decoding stay in rail.ts. Results are wrapped
 * as untrusted reference data because they come from an external website.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import {
  formatRailResult,
  railClient,
  RAIL_DEFAULT_LIMIT,
  RAIL_MAX_LIMIT,
} from "./rail.js";

const railParameters = obj({
  from: str({
    minLength: 1,
    description:
      "Departure station: an exact 12306 station name such as 北京南, or a telecode such as VNP. 北京 and 北京南 are different stations.",
  }),
  to: str({
    minLength: 1,
    description: "Arrival station, using the same forms as `from`.",
  }),
  date: str({
    minLength: 10,
    maxLength: 10,
    description: "Travel date in YYYY-MM-DD, China Standard Time. Today or later.",
  }),
  train_types: opt(
    arr(str({ minLength: 1, maxLength: 4 }), {
      description:
        'Optional train-number prefixes to keep, such as ["G", "D"] for high-speed trains. Chinese labels like 高铁 and 动车 are also accepted.',
    }),
  ),
  depart_after: opt(str({ description: "Only trains departing at or after this local time, HH:MM." })),
  depart_before: opt(str({ description: "Only trains departing at or before this local time, HH:MM." })),
  sort: opt(
    oneOf(["departure", "arrival", "duration"], {
      description: "Sort order. Defaults to departure time.",
    }),
  ),
  limit: opt(
    int({
      minimum: 1,
      maximum: RAIL_MAX_LIMIT,
      description: `Maximum trains to return. Defaults to ${RAIL_DEFAULT_LIMIT}.`,
    }),
  ),
  refresh: opt(
    bool({
      description:
        "Set true to bypass the 2-minute result cache and query 12306 again, for example when the user asks for the latest availability.",
    }),
  ),
});

export const railTicketsTool: AgentTool<typeof railParameters> = {
  name: "rail_tickets",
  label: "Rail Tickets",
  description:
    "Query 12306 for live train availability between two stations in mainland China on one date. Returns train numbers, departure/arrival times, duration and seat availability with prices. Read-only: it never logs in, holds seats or buys tickets. Use exact station names such as 北京南 or telecodes such as VNP. A route/date result is cached in memory for 2 minutes; changing filters, sorting or limit reuses the full cached list without another request.",
  parameters: railParameters,
  executionMode: "sequential",
  execute: async (_toolCallId, params, signal) => {
    const result = await railClient.search(params, signal);
    return {
      content: [{ type: "text", text: formatRailResult(result) }],
      details: result,
    };
  },
};
