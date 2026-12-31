import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { wrapUntrusted } from "../tool-harness.js";
import type { ToolPolicy } from "../tool-permissions.js";
import { cron, type CronService } from "./cron.js";
import { CRON_REPEATS } from "./cron-schedule.js";

const id = str({ description: "The scheduled task ID returned by cron_schedule or cron_inspect." });
const schedule = obj({
  at: str({ maxLength: 80, description: "First future ISO 8601 date-time. For weekdays choose Monday through Friday." }),
  repeat: opt(oneOf(CRON_REPEATS, { description: "Omit for a one-time task. Monthly runs use the last day in shorter months." })),
  timeZone: opt(str({ maxLength: 80, description: "For recurring tasks, use the requested IANA zone or Runtime timezone to follow daylight saving. An explicit offset in at must agree. Without this field an explicit offset stays fixed." })),
  task: str({ maxLength: 16000, description: "The complete assignment to execute at that time." }),
  title: opt(str({ maxLength: 140, description: "Optional short label for the task." })),
});
const inspect = obj({ action: oneOf(["list", "view", "runs"]), id: opt(id) });
const cancel = obj({ id });
function output(value: unknown, tool: string) {
  return { content: [{ type: "text" as const, text: wrapUntrusted(tool, JSON.stringify(value)) }], details: {} };
}

export function createCronTools(sessionId?: string, service: CronService = cron) {
  const cronSchedule: AgentTool<typeof schedule> & ToolPolicy = {
    permission: "ask",
    name: "cron_schedule", label: "Schedule a task", parameters: schedule,
    description: [
      "Schedule a one-time or recurring task only for explicit future-time requests. Set repeat only when the user asks for recurring work. Write reusable instructions relative to each run, not a fixed date.",
      "Convert relative times using the Runtime date and timezone. Send an ISO 8601 date-time with a timezone offset whenever possible. Include all context, constraints and the desired output in task.",
      "The task will run in a separate background worker with the normal Yours tools and its result will be sent back to this conversation. Do not claim it is scheduled until the tool succeeds.",
    ].join(" "),
    execute: async (_call, input) => {
      if (!sessionId) throw new Error("Scheduling is only available from a foreground chat.");
      return output(service.add(input, sessionId), "cron_schedule");
    },
  };
  const cronInspect: AgentTool<typeof inspect> = {
    name: "cron_inspect", label: "Inspect scheduled tasks", parameters: inspect,
    description: "List schedules, view a task, or use runs with a task ID for recent execution results. For recurring tasks at is the current or next scheduled time; firstAt is the original time. Timestamps are epoch milliseconds.",
    execute: async (_call, input) => {
      if (input.action === "list") {
        if (input.id) throw new Error("list does not accept id.");
        return output(service.list(), "cron_inspect");
      }
      if (!input.id) throw new Error(`${input.action} requires id.`);
      if (input.action === "runs") return output(service.runs(input.id), "cron_inspect");
      return output(service.view(input.id), "cron_inspect");
    },
  };
  const cronCancel: AgentTool<typeof cancel> & ToolPolicy = {
    permission: "ask",
    approvalContext: ({ id }) => service.view(String(id)).task,
    name: "cron_cancel", label: "Cancel scheduled task", parameters: cancel,
    description: "Cancel a pending, running or retrying task when explicitly requested. This stops the whole series, not just one occurrence. Already queued reports are not retracted.",
    execute: async (_call, input) => output(service.cancel(input.id), "cron_cancel"),
  };
  return [cronSchedule, cronInspect, cronCancel] as const;
}
