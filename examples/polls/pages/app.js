// The page reads and writes polls only through env.POLLS (db.env()): the rules lock the polls
// and ballots collections, so the binding is the only way in, for this page as for agents.
import { createSiteClient } from "/__flamingo/client.js";

const statusEl = document.getElementById("status");
const pollsEl = document.getElementById("polls");
const form = document.getElementById("new-poll");
const formError = document.getElementById("form-error");

/** A readable message for a failed call (Flamingo errors arrive as their JSON envelope). */
function messageOf(err) {
  const text = err instanceof Error ? err.message : String(err);
  try {
    return JSON.parse(text).error?.message ?? text;
  } catch {
    return text;
  }
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.filter((c) => c != null));
  return node;
}

let env;

async function connect() {
  const { db } = await createSiteClient();
  env = await db.env();
}

async function refresh() {
  try {
    const polls = await env.POLLS.list();
    render(polls);
    statusEl.textContent = polls.length ? "" : "No polls yet: ask the first question.";
  } catch (err) {
    statusEl.textContent = `Could not load polls: ${messageOf(err)}`;
  }
}

function render(polls) {
  pollsEl.replaceChildren(...polls.map(pollCard));
}

function pollCard(poll) {
  const error = el("span", { class: "error", role: "alert" });
  const run = (action) => async () => {
    error.textContent = "";
    try {
      await action();
      await refresh();
    } catch (err) {
      error.textContent = messageOf(err);
    }
  };
  const total = poll.ballots;
  const rows = poll.choices.map((choice, i) => {
    const votes = poll.counts[i] ?? 0;
    const share = total ? Math.round((votes / total) * 100) : 0;
    const chosen = poll.mine === choice;
    return el(
      "li",
      { class: chosen ? "choice chosen" : "choice" },
      el(
        "button",
        {
          class: "vote",
          disabled: !poll.open,
          "aria-pressed": chosen ? "true" : "false",
          // Pipelined: poll() and vote() reach the binding in one round trip.
          onclick: run(() => env.POLLS.poll(poll.id).vote(choice)),
        },
        el("span", { class: "label" }, choice),
        el("span", { class: "count" }, `${votes} · ${share}%`),
        el("span", { class: "bar", style: `--share: ${share}%` }),
      ),
    );
  });
  const meta = [
    `${total} ${total === 1 ? "vote" : "votes"}`,
    `opened by ${poll.openedBy}`,
    poll.open ? (poll.closesAt ? `closes ${new Date(poll.closesAt).toLocaleString()}` : "open") : "closed",
    poll.mine ? `you voted ${poll.mine}` : null,
  ].filter(Boolean);
  return el(
    "article",
    { class: poll.open ? "card poll" : "card poll closed", "data-poll": poll.id },
    el("h2", {}, poll.question),
    el("ul", { class: "choices" }, ...rows),
    el(
      "div",
      { class: "row" },
      el("span", { class: "muted" }, meta.join(" · ")),
      poll.open && poll.canClose ? el("button", { class: "ghost", onclick: run(() => env.POLLS.poll(poll.id).close()) }, "Close poll") : null,
    ),
    error,
  );
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  formError.textContent = "";
  const data = new FormData(form);
  const choices = String(data.get("choices") ?? "")
    .split("\n")
    .map((c) => c.trim())
    .filter(Boolean);
  try {
    await env.POLLS.open(String(data.get("question") ?? ""), choices);
    form.reset();
    await refresh();
  } catch (err) {
    formError.textContent = messageOf(err);
  }
});

try {
  await connect();
  await refresh();
  // Others vote too: catch up now and then, and whenever the viewer comes back.
  setInterval(refresh, 15_000);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && refresh());
} catch (err) {
  statusEl.textContent = `Could not connect: ${messageOf(err)}`;
}
