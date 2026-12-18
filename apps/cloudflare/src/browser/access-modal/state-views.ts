import type { ApiAccessContext, ApiApproveBody } from "@flamingo/protocol";
import {
  dbDisplayTitle,
  describeResourceKind,
  el,
  errorMessage,
  makeButton,
  providerDisplayName,
  safeSetupUrl,
  type ModalViewContext,
} from "./dom-helpers.ts";

export function renderLoading(ctx: ModalViewContext, message = "Checking connection access…"): void {
  ctx.clearContent();
  ctx.appendAppNote();
  const row = el("div", "loading-row");
  row.append(el("span", "spinner"), el("span", undefined, message));
  ctx.bodyEl.append(row);
  ctx.makeFooter("", [makeButton("Cancel", "ghost", () => ctx.closeAndResolve())]);
}

export function renderFatalError(ctx: ModalViewContext, err: unknown): void {
  ctx.clearContent();
  ctx.appendAppNote();
  ctx.bodyEl.append(el("div", "callout danger", errorMessage(err)));
  ctx.makeFooter("", [
    makeButton("Close", "ghost", () => ctx.closeAndResolve()),
    makeButton("Retry", "primary", () => ctx.loadAndRoute()),
  ]);
}

export function renderNeedsSetup(
  ctx: ModalViewContext,
  access: ApiAccessContext,
  notice?: string,
): void {
  ctx.clearContent();
  ctx.appendAppNote();
  const providerLabel = providerDisplayName(access);
  const dbTitle = dbDisplayTitle(access, ctx.databaseName);
  ctx.bodyEl.append(
    el(
      "p",
      "copy",
      `Your organization needs a ${providerLabel} connection before ${dbTitle} can use it.`,
    ),
  );
  const statusArea = el("div");
  if (notice) statusArea.append(el("div", "callout", notice));
  ctx.bodyEl.append(statusArea);

  const cancelBtn = makeButton("Cancel", "ghost", () => ctx.closeAndResolve());
  if (access.canSetup) {
    const checkBtn = makeButton("Check again", "secondary", async () => {
      checkBtn.disabled = true;
      checkBtn.textContent = "Checking…";
      try {
        const next = await ctx.fetchAccess();
        if (next.grantState === "needs_setup") {
          renderNeedsSetup(
            ctx,
            next,
            "Still waiting for the connection to be set up. Complete setup in the other tab, then check again.",
          );
        } else {
          await ctx.routeAccess(next, { autoFinishReady: true });
        }
      } catch (err) {
        ctx.renderFatalError(err);
      }
    });
    const setupBtn = makeButton("Open Connections Setup", "primary", () => {
      window.open(
        safeSetupUrl(access.setupUrl || "/settings/connections"),
        "flamingo-connections-setup",
        "noopener,noreferrer",
      );
      statusArea.replaceChildren(
        el(
          "div",
          "callout",
          "Connections Setup opened in another tab. Return here and click “Check again” once created.",
        ),
      );
    });
    ctx.makeFooter("", [cancelBtn, checkBtn, setupBtn]);
    setupBtn.focus();
  } else {
    const requestBtn = makeButton("Request setup from org admin", "primary", () =>
      ctx.submitAdminRequest(requestBtn, statusArea, "Admins notified in Inbox"),
    );
    ctx.makeFooter("", [cancelBtn, requestBtn]);
    requestBtn.focus();
  }
}

export function renderNeedsGrant(ctx: ModalViewContext, access: ApiAccessContext): void {
  ctx.clearContent();
  ctx.appendAppNote();
  const providerLabel = providerDisplayName(access);
  const dbTitle = dbDisplayTitle(access, ctx.databaseName);
  ctx.bodyEl.append(
    el(
      "p",
      "copy",
      `${dbTitle} is asking to use your organization's ${providerLabel} connection.`,
    ),
  );

  const card = el("div", "card");
  if (access.connectionName) {
    const row = el("div", "meta-row");
    row.append(el("span", "meta-label", "Connection"));
    const pills = el("div", "pills");
    pills.append(el("span", "pill", access.connectionName));
    row.append(pills);
    card.append(row);
  }
  if (access.hosts.length > 0) {
    const row = el("div", "meta-row");
    row.append(el("span", "meta-label", "Target hosts"));
    const pills = el("div", "pills");
    for (const host of access.hosts) pills.append(el("span", "pill", host));
    row.append(pills);
    card.append(row);
  }
  if (access.requestedScopes.length > 0) {
    const row = el("div", "meta-row");
    row.append(el("span", "meta-label", "Requested scopes"));
    const pills = el("div", "pills");
    for (const scope of access.requestedScopes) pills.append(el("span", "pill", scope));
    row.append(pills);
    card.append(row);
  }
  if (card.childElementCount > 0) ctx.bodyEl.append(card);

  let automatedCheckbox: HTMLInputElement | null = null;
  if (access.canApprove) {
    const label = el("label", "checkbox-row");
    automatedCheckbox = document.createElement("input");
    automatedCheckbox.type = "checkbox";
    automatedCheckbox.checked = access.requestedAutomation;
    const textWrap = el("div", "checkbox-text");
    textWrap.append(
      el("span", "checkbox-title", "Allow automated access (server bindings)"),
      el(
        "span",
        "checkbox-desc",
        "Permits stored server bindings in this database to use this connection.",
      ),
    );
    label.append(automatedCheckbox, textWrap);
    ctx.bodyEl.append(label);
  }

  const statusArea = el("div");
  ctx.bodyEl.append(statusArea);

  const cancelBtn = makeButton("Cancel", "ghost", () => ctx.closeAndResolve());
  if (access.canApprove) {
    const approveBtn = makeButton("Approve access", "primary", async () => {
      approveBtn.disabled = true;
      approveBtn.textContent = "Approving…";
      statusArea.replaceChildren();
      try {
        const body: ApiApproveBody = { automation: Boolean(automatedCheckbox?.checked) };
        await ctx.api.approve(body);
        const next = await ctx.fetchAccess();
        await ctx.routeAccess(next, { autoFinishReady: true });
      } catch (err) {
        approveBtn.disabled = false;
        approveBtn.textContent = "Approve access";
        statusArea.append(el("div", "callout danger", errorMessage(err)));
      }
    });
    ctx.makeFooter("", [cancelBtn, approveBtn]);
    approveBtn.focus();
  } else {
    const requestBtn = makeButton("Request approval from maintainer", "primary", () =>
      ctx.submitAdminRequest(requestBtn, statusArea, "Maintainers notified in Inbox"),
    );
    ctx.makeFooter("", [cancelBtn, requestBtn]);
    requestBtn.focus();
  }
}

export function renderNeedsConnect(
  ctx: ModalViewContext,
  access: ApiAccessContext,
  notice?: string,
): void {
  ctx.clearContent();
  ctx.appendAppNote();
  const providerLabel = providerDisplayName(access);
  const dbTitle = dbDisplayTitle(access, ctx.databaseName);
  ctx.bodyEl.append(
    el(
      "p",
      "copy",
      `Sign in to your ${providerLabel} account so ${dbTitle} can make requests on your behalf.`,
    ),
  );
  const statusArea = el("div");
  if (notice) statusArea.append(el("div", "callout", notice));
  ctx.bodyEl.append(statusArea);

  const cancelBtn = makeButton("Cancel", "ghost", () => ctx.closeAndResolve());
  const connectBtn = makeButton(`Connect your ${providerLabel} account`, "primary", async () => {
    connectBtn.disabled = true;
    connectBtn.textContent = "Waiting for sign-in…";
    statusArea.replaceChildren(
      el("div", "callout", "Complete sign-in in the popup window to continue."),
    );
    try {
      // Triggered directly from this click handler inside the trusted Shell frame.
      await ctx.connectPopup();
      const next = await ctx.fetchAccess();
      if (next.grantState === "needs_connect") {
        renderNeedsConnect(ctx, next, "Sign-in was not completed. Try again when you're ready.");
      } else {
        await ctx.routeAccess(next, { autoFinishReady: true });
      }
    } catch (err) {
      connectBtn.disabled = false;
      connectBtn.textContent = `Connect your ${providerLabel} account`;
      statusArea.replaceChildren(el("div", "callout danger", errorMessage(err)));
    }
  });
  ctx.makeFooter("", [cancelBtn, connectBtn]);
  connectBtn.focus();
}

export function renderReadySummary(ctx: ModalViewContext, access: ApiAccessContext): void {
  ctx.clearContent();
  ctx.appendAppNote();
  const providerLabel = providerDisplayName(access);
  const dbTitle = dbDisplayTitle(access, ctx.databaseName);
  ctx.bodyEl.append(
    el("div", "callout success", `${providerLabel} access is active for ${dbTitle}.`),
  );

  if (access.resources.length > 0) {
    const card = el("div", "card");
    card.append(el("span", "meta-label", "Approved resources"));
    const list = el("div", "resource-list");
    for (const r of access.resources) {
      const row = el("div", "resource-item readonly");
      const meta = el("div", "resource-meta");
      meta.append(el("span", "resource-label", r.label));
      if (r.subtitle || r.id !== r.label) {
        meta.append(el("span", "resource-sub", r.subtitle || r.id));
      }
      row.append(meta, el("span", "tag", r.kind));
      list.append(row);
    }
    card.append(list);
    ctx.bodyEl.append(card);
  }

  if (access.availableResourceTypes.length > 0) {
    const typeActions = el("div", "type-actions");
    for (const rt of access.availableResourceTypes) {
      const desc = describeResourceKind(rt.kind, rt);
      const btn = makeButton(`Choose specific ${desc.label}`, "secondary", () =>
        ctx.openResourcePicker(access, rt.kind, true),
      );
      typeActions.append(btn);
    }
    ctx.bodyEl.append(typeActions);
  }

  const doneBtn = makeButton("Done", "primary", () => ctx.closeAndResolve());
  ctx.makeFooter("", [doneBtn]);
  doneBtn.focus();
}
