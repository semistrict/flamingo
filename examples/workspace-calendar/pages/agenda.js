import { createSiteClient } from "/__flamingo/client.js";

const el = (id) => document.getElementById(id);
const node = (tag, text) => {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  return element;
};
const format = (options) => new Intl.DateTimeFormat(undefined, options);
const date = format({ month: "short", day: "numeric" });
const weekday = format({ weekday: "short" });
const day = format({ weekday: "long", month: "short", day: "numeric" });
const time = format({ timeStyle: "short" });
let site, agenda, nextPage, lastDay, start, end, grantedCalendar;

function showWeek() {
  start = new Date();
  end = new Date(start);
  end.setDate(start.getDate() + 7);
  end.setHours(0, 0, 0, 0);
  el("week").replaceChildren();
  for (let d = new Date(start); d < end; d.setDate(d.getDate() + 1)) {
    const cell = node("li", weekday.format(d));
    cell.append(node("strong", String(d.getDate())));
    el("week").append(cell);
  }
  el("range").textContent = date.formatRange(start, new Date(end - 1)) + " · " + time.resolvedOptions().timeZone;
}

function render(event) {
  const when = event.start?.dateTime ?? (event.start?.date && event.start.date + "T00:00:00");
  if (!when || event.status === "cancelled") return;
  const at = new Date(when);
  const heading = day.format(at);
  if (heading !== lastDay) el("events").append(node("h2", heading));
  lastDay = heading;
  const row = node("article");
  row.append(node("time", event.start.date ? "All day" : time.format(at)), node("strong", event.summary || "Busy"));
  el("events").append(row);
}

function localStamp(d) {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}

async function load(pageToken) {
  if (!pageToken) {
    showWeek();
    el("events").replaceChildren();
    lastDay = null;
  }
  el("message").textContent = "Loading events…";
  const response = await agenda.fetch("https://calendarmcp.googleapis.com/mcp/v1", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: {
        name: "list_events",
        arguments: {
          startTime: localStamp(start), endTime: localStamp(end),
          timeZone: time.resolvedOptions().timeZone, orderBy: "startTime", pageSize: 50, pageToken,
          ...(grantedCalendar ? { calendarId: grantedCalendar.id } : {}),
        },
      },
    }),
  });
  if (!response.ok) throw new Error("Calendar returned HTTP " + response.status + ". Check Workspace MCP access and reconnect.");
  const raw = await response.text();
  const reply = response.headers.get("Content-Type")?.includes("text/event-stream")
    ? raw.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5))).find(msg => msg.id === 1)
    : JSON.parse(raw);
  if (!reply?.result || reply.result.isError) throw new Error("Calendar could not list events. Check the account and Workspace permissions.");
  const data = reply.result.structuredContent ?? JSON.parse(reply.result.content.find(item => item.type === "text").text);
  for (const event of data.events ?? []) render(event);
  nextPage = data.nextPageToken;
  el("more").hidden = !nextPage;
  el("message").textContent = lastDay || nextPage ? "" : "No upcoming events this week.";
}

const ACCESS_REQUEST = {
  reason: "Display your upcoming 7-day read-only agenda",
  resource: { kind: "calendar", label: "Calendar" },
};

async function requestCalendarAccess() {
  if (typeof agenda.requestAccess === "function") {
    await agenda.requestAccess(ACCESS_REQUEST);
  } else {
    await agenda.connect();
  }
  await check();
}

async function check() {
  const status = (await site.apis.list()).find(api => api.id === "agenda");
  const ready = (status?.auth === "oauth2" || status?.auth === "connection") && !status.needsGrant;
  const connected = ready && status.connected;
  grantedCalendar = Array.isArray(status?.resources)
    ? status.resources.find(resource => resource.kind === "calendar") ?? null
    : null;
  el("setup").hidden = !!connected;
  el("refresh").hidden = el("disconnect").hidden = !connected;
  el("calendar-scope").hidden = el("switch-calendar").hidden = !(connected && grantedCalendar);
  el("calendar-scope").textContent = grantedCalendar ? grantedCalendar.label || grantedCalendar.id : "";
  el("setup-access").hidden = el("check").hidden = ready;
  el("connect").hidden = !ready;
  el("more").hidden = true;
  el("message").textContent = "";
  el("events").replaceChildren();
  if (connected) return load();
  el("instructions").textContent = ready
    ? "Approve read-only access to show events from your selected Google Calendar."
    : "A maintainer needs to approve read-only access to Google Calendar. Select Set up Google Calendar to request approval and connect your account right here.";
}

async function run(task) {
  const buttons = document.querySelectorAll("button");
  buttons.forEach(button => button.disabled = true);
  try {
    await task();
  } catch (error) {
    if (/cancel/i.test(error?.message ?? "")) {
      el("message").textContent = "";
      return;
    }
    el("message").textContent = error.message;
    el("check").hidden = false;
    el("setup").hidden = false;
    el("instructions").textContent = "Check your connection and try again.";
  } finally {
    buttons.forEach(button => button.disabled = false);
  }
}

showWeek();
el("setup-access").onclick = () => run(requestCalendarAccess);
el("connect").onclick = () => run(requestCalendarAccess);
el("switch-calendar").onclick = () => run(requestCalendarAccess);
el("disconnect").onclick = () => run(async () => { await agenda.disconnect(); await check(); });
el("more").onclick = () => run(() => load(nextPage));
el("refresh").onclick = el("check").onclick = () => run(check);
run(async () => {
  ({ site } = await createSiteClient());
  agenda = site.apis.open("agenda");
  await check();
});
