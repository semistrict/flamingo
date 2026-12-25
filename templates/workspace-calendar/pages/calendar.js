// Google Calendar's MCP server, called as the viewer. Flamingo adds their token on the server.
const SERVER = "https://calendarmcp.googleapis.com/mcp/v1";

/** One page of events, in order: `nextPage` is there when more follow. */
export async function listEvents(calendar, { start, end }, page) {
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

function toEvent({ start, summary }) {
  const allDay = Boolean(start.date);
  return { at: new Date(allDay ? `${start.date}T00:00:00` : start.dateTime), allDay, title: summary || "Busy" };
}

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
