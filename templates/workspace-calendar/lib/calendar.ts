import type { ApiResult } from "flamingo/react";
import type { Span } from "@/lib/days";
import type { CalendarEvent } from "@/lib/events";

// Google Calendar's MCP server, called as the viewer. Flamingo adds their token on the server.
const SERVER = "https://calendarmcp.googleapis.com/mcp/v1";

const PAGES = 4;

type Calendar = Pick<ApiResult, "fetch">;

/** What is read of a `list_events` reply. */
interface EventPage {
  events?: GoogleEvent[];
  nextPageToken?: string;
}

interface GoogleEvent {
  start?: GoogleTime;
  end?: GoogleTime;
  summary?: string;
  status?: string;
}

/** An all-day event has dates, in the viewer's own time zone. */
interface GoogleTime {
  date?: string;
  dateTime?: string;
}

/** The answer of an MCP server to a tool call. */
interface ToolReply {
  id: number;
  result?: { isError?: boolean; structuredContent?: unknown; content: { type: string; text: string }[] };
}

/** The events between two times, in order: up to four pages of fifty. */
export async function listEvents(calendar: Calendar, week: Span): Promise<CalendarEvent[]> {
  const events: CalendarEvent[] = [];
  let page: string | undefined;
  for (let count = 0; count < PAGES && (count === 0 || page); count++) {
    const next = await listPage(calendar, week, page);
    events.push(...(next.events ?? []).flatMap(toEvent));
    page = next.nextPageToken;
  }
  return events;
}

const listPage = (calendar: Calendar, { start, end }: Span, page?: string) =>
  callTool<EventPage>(calendar, "list_events", {
    startTime: localTime(start),
    endTime: localTime(end),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    orderBy: "startTime",
    pageSize: 50,
    pageToken: page,
  });

/** Nothing for one that was called off. */
function toEvent({ start, end, summary, status }: GoogleEvent): CalendarEvent[] {
  if (!start || status === "cancelled") return [];
  const at = toTime(start);
  return [{ at, until: end ? toTime(end) : at, allDay: Boolean(start.date), title: summary || "Busy" }];
}

const toTime = ({ date, dateTime = "" }: GoogleTime) => new Date(date ? `${date}T00:00:00` : dateTime);

async function callTool<Result>(calendar: Calendar, name: string, args: object): Promise<Result> {
  const response = await calendar.fetch(SERVER, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  if (!response.ok) throw new Error(`Calendar returned HTTP ${response.status}. Check Workspace MCP access and reconnect.`);
  const result = (await readReply(response))?.result;
  if (!result || result.isError) throw new Error("Calendar could not list events. Check the account and Workspace permissions.");
  return (result.structuredContent ?? JSON.parse(result.content.find(({ type }) => type === "text")?.text ?? "{}")) as Result;
}

/** An MCP server answers with JSON, or with a stream of events of which one is the reply. */
async function readReply(response: Response): Promise<ToolReply | undefined> {
  if (!response.headers.get("Content-Type")?.includes("text/event-stream")) return response.json();
  const lines = (await response.text()).split(/\r?\n/).filter((line) => line.startsWith("data:"));
  return lines.map((line) => JSON.parse(line.slice("data:".length)) as ToolReply).find(({ id }) => id === 1);
}

/** The time on the viewer's clock, such as 2026-08-25T09:30:00. */
const localTime = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
