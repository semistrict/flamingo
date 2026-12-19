import { toFlamingoError, type ApiAccessContext, type ApiPersonalConnectBody } from "@flamingo/protocol";

export interface PersonalSectionHelpers {
  el: <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    cls?: string,
    text?: string,
    attrs?: Record<string, string>,
  ) => HTMLElementTagNameMap[K];
  makeBtn: (
    label: string,
    variant: "primary" | "secondary" | "ghost",
    onClick: () => void | Promise<void>,
  ) => HTMLButtonElement;
  safeUrl: (raw: string | null, allowHttps: boolean) => string | null;
  connectionLabel: (ctx: ApiAccessContext) => string;
  runAction: (
    btn: HTMLButtonElement,
    busyText: string,
    statusEl: HTMLElement,
    fn: () => Promise<void>,
  ) => Promise<void>;
  postPersonalConnect: (body: ApiPersonalConnectBody) => Promise<ApiAccessContext>;
  onConnected: (next: ApiAccessContext) => Promise<void>;
  onConflict: (notice: string) => Promise<void>;
}

export const PERSONAL_SECTION_STYLES = `
.personal-card{padding:13px 14px;border-radius:11px;background:var(--sf);border:1px solid var(--bds);display:flex;flex-direction:column;gap:10px}
.personal-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.personal-title{margin:0;font-size:13.5px;font-weight:650;color:var(--fg)}
.personal-meta{font-size:12px;color:var(--mu);margin:0;overflow-wrap:anywhere}
.personal-link{font-size:12px;font-weight:550;color:var(--pr);text-decoration:none;white-space:nowrap}
.personal-link:hover{text-decoration:underline}
.personal-form{display:flex;flex-direction:column;gap:8px}
.personal-input{width:100%;padding:8px 10px;border-radius:8px;border:1px solid var(--bds);background:var(--bg);color:var(--fg);font:13px/1.4 var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);outline:none}
.personal-input:focus{border-color:var(--pr);box-shadow:0 0 0 2px color-mix(in oklch,var(--pr) 25%,transparent)}
.personal-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.personal-note{margin:0;font-size:11.5px;line-height:1.4;color:var(--mu)}
.personal-toggle{all:unset;font-size:12px;color:var(--mu);cursor:pointer;text-decoration:underline;text-underline-offset:2px}
.personal-toggle:hover{color:var(--fg)}
.personal-divider{display:flex;align-items:center;gap:10px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--mu)}
.personal-divider::before,.personal-divider::after{content:"";flex:1;height:1px;background:var(--bd)}
.personal-details{display:flex;flex-direction:column;gap:10px}
.personal-summary{list-style:none;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 12px;border-radius:10px;background:var(--sf);border:1px solid var(--bd);font-size:12.5px;font-weight:600;color:var(--fg);cursor:pointer;user-select:none}
.personal-summary::-webkit-details-marker{display:none}
.personal-summary::after{content:"▸";font-size:11px;color:var(--mu);transition:transform 120ms ease}
.personal-details[open]>.personal-summary::after{transform:rotate(90deg)}
.personal-summary:hover{background:var(--sfh)}
.personal-summary:focus-visible{outline:2px solid var(--pr);outline-offset:2px}
`;

/**
 * Render the in-place personal token (PAT / API key) section inside the Shadow DOM
 * Connection Access modal. Every dynamic value is written strictly via `textContent`.
 */
export function buildPersonalConnectionSection(
  ctx: ApiAccessContext,
  dbTitle: string,
  statusEl: HTMLElement,
  h: PersonalSectionHelpers,
  opts?: { buttonVariant?: "primary" | "secondary" },
): { container: HTMLElement; primaryFocus: HTMLElement } | null {
  const pc = ctx.personalConnection;
  if (!pc?.supported) return null;

  const btnVariant = opts?.buttonVariant ?? "primary";
  const label = h.connectionLabel(ctx);
  const isCustomHost = ctx.provider === null || ctx.provider === "custom";
  const privacyNote = isCustomHost
    ? "Encrypted & private to you — never shared with teammates."
    : "Encrypted & private to you — never shared with teammates or readable by this page.";
  const card = h.el("div", "personal-card");
  let primaryFocus: HTMLElement;

  const appendCustomHostWarning = (target: HTMLElement) => {
    if (!isCustomHost) return;
    target.append(
      h.el(
        "div",
        "callout warning",
        `Your token will be sent directly to ${ctx.hosts.join(", ")} — a custom host not verified by Flamingo.`,
      ),
    );
  };

  const appendScopePills = (target: HTMLElement) => {
    const rows: Array<[string, string[]]> = [
      ["Target hosts", ctx.hosts],
      ["Requested scopes", ctx.requestedScopes],
    ];
    for (const [rowLabel, values] of rows) {
      if (!values.length) continue;
      const row = h.el("div", "row");
      const pills = h.el("div", "pills");
      for (const v of values) pills.append(h.el("span", "pill", v));
      row.append(h.el("span", "label", rowLabel), pills);
      target.append(row);
    }
  };

  const submitPersonalConnect = async (
    body: ApiPersonalConnectBody,
    afterConnect?: () => void,
  ): Promise<void> => {
    try {
      const next = await h.postPersonalConnect(body);
      afterConnect?.();
      await h.onConnected(next);
    } catch (err) {
      const flg = toFlamingoError(err);
      if (flg.code === "VERSION_CONFLICT" || flg.status === 409) {
        await h.onConflict(flg.message);
        return;
      }
      throw err;
    }
  };

  const renderNewTokenForm = (container: HTMLElement): HTMLElement => {
    container.replaceChildren();
    const head = h.el("div", "personal-head");
    head.append(h.el("h3", "personal-title", `Use a personal ${label} token`));
    const docsHref = h.safeUrl(pc.docsUrl ?? null, true);
    if (docsHref) {
      const link = h.el("a", "personal-link", `Create token ↗`, {
        href: docsHref,
        target: "_blank",
        rel: "noopener noreferrer",
      });
      head.append(link);
    }
    container.append(head);
    appendCustomHostWarning(container);

    const form = h.el("form", "personal-form");
    const placeholder = pc.tokenHint?.trim() || "Paste your personal token or API key";
    const input = h.el("input", "personal-input", undefined, {
      type: "password",
      autocomplete: "off",
      spellcheck: "false",
      placeholder,
      "aria-label": `Personal ${label} token`,
    });
    const saveBtn = h.el("button", `btn btn-${btnVariant}`, "Save & connect", { type: "submit" });

    async function submitNewToken() {
      const secret = input.value.trim();
      if (!secret) {
        statusEl.replaceChildren(h.el("div", "callout danger", "Enter a personal token or API key first."));
        input.focus();
        return;
      }
      const generation = ctx.generation?.trim();
      if (!generation) {
        await h.onConflict("Could not verify this app's API permissions. Review the updated scope and try again.");
        return;
      }
      await h.runAction(saveBtn, "Verifying & saving…", statusEl, () =>
        submitPersonalConnect({ secret, generation }, () => {
          input.value = "";
        }),
      );
    }

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      void submitNewToken();
    });

    form.append(input);
    appendScopePills(form);

    const actions = h.el("div", "personal-actions");
    const note = h.el("p", "personal-note", privacyNote);
    actions.append(saveBtn);
    if (pc.hasSaved) {
      const backBtn = h.el("button", "personal-toggle", "Use saved token instead", { type: "button" });
      backBtn.addEventListener("click", () => {
        statusEl.replaceChildren();
        const focusEl = renderSavedTokenView(container);
        focusEl.focus();
      });
      actions.append(backBtn);
    }
    form.append(note, actions);
    container.append(form);
    return input;
  };

  const renderSavedTokenView = (container: HTMLElement): HTMLElement => {
    container.replaceChildren();
    const head = h.el("div", "personal-head");
    head.append(h.el("h3", "personal-title", `Use your personal ${label} token`));
    if (pc.savedLabel) {
      head.append(h.el("span", "pill", pc.savedLabel));
    }
    container.append(head);
    appendCustomHostWarning(container);

    container.append(
      h.el(
        "p",
        "personal-meta",
        `Allow ${dbTitle} to use your saved personal ${label} token for these destinations:`,
      ),
    );
    appendScopePills(container);
    container.append(h.el("p", "personal-note", privacyNote));

    const actions = h.el("div", "personal-actions");
    const allowBtn = h.makeBtn("Allow for this app", btnVariant, () =>
      h.runAction(allowBtn, "Allowing…", statusEl, async () => {
        const generation = ctx.generation?.trim();
        if (!generation) {
          await h.onConflict("Could not verify this app's API permissions. Review the updated scope and try again.");
          return;
        }
        await submitPersonalConnect({ useExisting: true, generation });
      }),
    );
    const replaceBtn = h.el("button", "personal-toggle", "Replace token", { type: "button" });
    replaceBtn.addEventListener("click", () => {
      statusEl.replaceChildren();
      const inputEl = renderNewTokenForm(container);
      inputEl.focus();
    });
    actions.append(allowBtn, replaceBtn);
    container.append(actions);
    return allowBtn;
  };

  primaryFocus = pc.hasSaved ? renderSavedTokenView(card) : renderNewTokenForm(card);
  return { container: card, primaryFocus };
}
