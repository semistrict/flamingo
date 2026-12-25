// Google Calendar's MCP server, called as the viewer. Flamingo adds their token on the server.
const SERVER = "https://calendarmcp.googleapis.com/mcp/v1";

const PAGES = 4;

/** The events between two times, in order: up to four pages of fifty. */
export async function listEvents(calendar, week) {
  const events = [];
  let page;
  for (let count = 0; count < PAGES && (count === 0 || page); count++) {
    const next = await listPage(calendar, week, page);
    events.push(...next.events);
    page = next.nextPage;
  }
  return events;
}

async function listPage(calendar, { start, end }, page) {
  const { events = [], nextPageToken } = await callTool(calendar, "list_events", {
    startTime: localTime(start),
    endTime: localTime(end),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    orderBy: "startTime",
    pageSize: 50,
    pageToken: page,
  });
  return { events: events.filter((event) => event.start && event.status !== "cancelled").map(toEvent), nextPage: nextPageToken };
}

function toEvent({ start, end, summary }) {
  const at = toTime(start);
  return { at, until: end ? toTime(end) : at, allDay: Boolean(start.date), title: summary || "Busy" };
}

/** An all-day event has dates, in the viewer's own time zone. */
const toTime = ({ date, dateTime }) => new Date(date ? `${date}T00:00:00` : dateTime);

async function callTool(calendar, name, args) {
  const response = await calendar.fetch(SERVER, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  if (!response.ok) throw new Error(`Calendar returned HTTP ${response.status}. Check Workspace MCP access and reconnect.`);
  const { result } = (await readReply(response)) ?? {};
  if (!result || result.isError) throw new Error("Calendar could not list events. Check the account and Workspace permissions.");
  return result.structuredContent ?? JSON.parse(result.content.find((item) => item.type === "text").text);
}

/** An MCP server answers with JSON, or with a stream of events of which one is the reply. */
async function readReply(response) {
  if (!response.headers.get("Content-Type")?.includes("text/event-stream")) return response.json();
  const lines = (await response.text()).split(/\r?\n/).filter((line) => line.startsWith("data:"));
  return lines.map((line) => JSON.parse(line.slice("data:".length))).find((message) => message.id === 1);
}

/** The time on the viewer's clock, such as 2026-08-25T09:30:00. */
const localTime = (date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
