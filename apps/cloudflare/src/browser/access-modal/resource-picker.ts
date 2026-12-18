import type {
  ApiAccessContext,
  ApiResourcesPutBody,
  GrantedResource,
  ProviderResourceOption,
} from "@flamingo/protocol";
import {
  describeResourceKind,
  el,
  enforcementCalloutText,
  errorMessage,
  makeButton,
  type ModalViewContext,
} from "./dom-helpers.ts";

export async function openResourcePicker(
  ctx: ModalViewContext,
  access: ApiAccessContext,
  kind: string,
  multiple: boolean,
): Promise<void> {
  const rtMeta = access.availableResourceTypes.find((t) => t.kind === kind);
  let kindDesc = describeResourceKind(kind, rtMeta);
  let isEnforced = rtMeta?.enforced !== false;

  // Read-only view when viewer cannot edit resources.
  if (!access.canEditResources) {
    ctx.clearContent();
    ctx.appendAppNote();
    ctx.bodyEl.append(el("div", "callout", enforcementCalloutText(isEnforced)));
    const currentForKind = access.resources.filter((r) => r.kind === kind);
    if (currentForKind.length > 0) {
      const list = el("div", "resource-list");
      for (const item of currentForKind) {
        const row = el("div", "resource-item readonly");
        const meta = el("div", "resource-meta");
        meta.append(el("span", "resource-label", item.label));
        if (item.subtitle || item.id !== item.label) {
          meta.append(el("span", "resource-sub", item.subtitle || item.id));
        }
        row.append(meta, el("span", "tag", "Allowed"));
        list.append(row);
      }
      ctx.bodyEl.append(list);
    } else {
      ctx.bodyEl.append(
        el("div", "empty-state", `No ${kindDesc.pluralLabel} are approved for this app yet.`),
      );
    }
    const statusArea = el("div");
    ctx.bodyEl.append(statusArea);

    const closeButton = makeButton("Close", "ghost", () => ctx.closeAndResolve());
    const reqBtn = makeButton("Request access change from admin", "primary", () =>
      ctx.submitAdminRequest(reqBtn, statusArea, "Admins notified in Inbox"),
    );
    ctx.makeFooter("", [closeButton, reqBtn]);
    reqBtn.focus();
    return;
  }

  // Editable picker: load discovered resources first.
  ctx.renderLoading(`Loading ${kindDesc.pluralLabel}…`);

  let items: ProviderResourceOption[] = [];
  let discoveryError: string | null = null;
  const selectedMap = new Map<string, GrantedResource>();

  // Seed with currently granted resources for this kind.
  for (const existing of access.resources) {
    if (existing.kind === kind) {
      selectedMap.set(existing.id, existing);
    }
  }

  try {
    const data = await ctx.api.discoverResources(kind);
    kindDesc = describeResourceKind(kind, {
      label: data.label,
      pluralLabel: data.pluralLabel,
    });
    if (typeof data.enforced === "boolean") {
      isEnforced = data.enforced;
    }
    if (data.error) {
      discoveryError = data.error;
    }
    items = data.items.map((item) => ({
      id: item.id,
      label: item.label || item.id,
      ...(item.subtitle ? { subtitle: item.subtitle } : {}),
    }));
    for (const entry of data.selected) {
      selectedMap.set(entry.id, {
        kind: entry.kind || kind,
        id: entry.id,
        label: entry.label || entry.id,
        ...(entry.subtitle ? { subtitle: entry.subtitle } : {}),
        ...(entry.meta ? { meta: entry.meta } : {}),
      });
    }
  } catch (err) {
    discoveryError = errorMessage(err);
  }

  if (ctx.isClosed()) return;

  // Ensure any already-granted item not returned by discovery is still visible and selectable.
  const itemById = new Map(items.map((i) => [i.id, i]));
  const pinnedItems: ProviderResourceOption[] = [];
  for (const [id, granted] of selectedMap) {
    if (!itemById.has(id)) {
      const synthetic: ProviderResourceOption = {
        id: granted.id,
        label: granted.label,
        ...(granted.subtitle ? { subtitle: granted.subtitle } : {}),
      };
      pinnedItems.push(synthetic);
      itemById.set(id, synthetic);
    }
  }
  if (pinnedItems.length > 0) {
    items = [...pinnedItems, ...items];
  }

  // In single-select mode, keep at most one initial selection.
  if (!multiple && selectedMap.size > 1) {
    const first = selectedMap.entries().next().value;
    selectedMap.clear();
    if (first) selectedMap.set(first[0], first[1]);
  }

  ctx.clearContent();
  ctx.appendAppNote();

  // Trust callout reflecting whether Flamingo enforces this kind server-side.
  ctx.bodyEl.append(el("div", "callout", enforcementCalloutText(isEnforced)));

  const statusArea = el("div");
  if (discoveryError) {
    const errBox = el("div", "callout danger", discoveryError);
    statusArea.append(errBox);
  }
  ctx.bodyEl.append(statusArea);

  // Search filter (only when there are items to filter)
  let filterQuery = "";
  const searchInput = el("input", "search-input");
  searchInput.type = "search";
  searchInput.placeholder = `Filter ${kindDesc.pluralLabel}…`;
  searchInput.setAttribute("aria-label", `Filter ${kindDesc.pluralLabel}`);
  if (items.length > 0) {
    ctx.bodyEl.append(searchInput);
  }

  const listEl = el("div", "resource-list");
  listEl.setAttribute("role", multiple ? "group" : "radiogroup");
  listEl.setAttribute("aria-label", `Select ${kindDesc.pluralLabel}`);
  ctx.bodyEl.append(listEl);

  const cancelBtn = makeButton("Cancel", "ghost", () => ctx.closeAndResolve());
  const retryBtn = discoveryError
    ? makeButton("Retry", "secondary", () => openResourcePicker(ctx, access, kind, multiple))
    : null;

  const allowBtn = makeButton("Allow selected", "primary", async () => {
    const selectedList = [...selectedMap.values()];
    if (selectedList.length === 0) return;
    allowBtn.disabled = true;
    allowBtn.textContent = "Saving…";
    statusArea.replaceChildren();
    try {
      const body: ApiResourcesPutBody = { kind, resources: selectedList };
      await ctx.api.putResources(body);
      await ctx.closeAndResolve();
    } catch (err) {
      allowBtn.textContent = "Allow selected";
      updateFooter();
      statusArea.append(el("div", "callout danger", errorMessage(err)));
    }
  });

  const footerCount = el("span", "footer-left");

  function updateFooter(): void {
    const count = selectedMap.size;
    // Always require at least 1 selected item so saving can never silently turn a grant unrestricted.
    allowBtn.disabled = count === 0;
    footerCount.textContent =
      count === 0
        ? "None selected"
        : count === 1
          ? "1 selected"
          : `${count} selected`;
  }

  function toggleItem(item: ProviderResourceOption): void {
    if (multiple) {
      if (selectedMap.has(item.id)) {
        selectedMap.delete(item.id);
      } else {
        selectedMap.set(item.id, {
          kind,
          id: item.id,
          label: item.label,
          ...(item.subtitle ? { subtitle: item.subtitle } : {}),
        });
      }
    } else {
      selectedMap.clear();
      selectedMap.set(item.id, {
        kind,
        id: item.id,
        label: item.label,
        ...(item.subtitle ? { subtitle: item.subtitle } : {}),
      });
    }
    renderList();
    updateFooter();
  }

  function renderList(): void {
    listEl.replaceChildren();
    const q = filterQuery.trim().toLowerCase();
    const visible = q
      ? items.filter(
          (item) =>
            item.label.toLowerCase().includes(q) ||
            item.id.toLowerCase().includes(q) ||
            (item.subtitle && item.subtitle.toLowerCase().includes(q)),
        )
      : items;

    if (visible.length === 0) {
      const msg =
        items.length === 0
          ? discoveryError
            ? `Could not list ${kindDesc.pluralLabel}. Enter a ${kindDesc.label} ID manually below.`
            : `No ${kindDesc.pluralLabel} found. Enter a ${kindDesc.label} ID manually below.`
          : `No ${kindDesc.pluralLabel} match “${filterQuery.trim()}”.`;
      listEl.append(el("div", "empty-state", msg));
      return;
    }

    for (const item of visible) {
      const isSelected = selectedMap.has(item.id);
      const row = el("button", "resource-item");
      row.type = "button";
      row.setAttribute("role", multiple ? "checkbox" : "radio");
      row.setAttribute("aria-checked", isSelected ? "true" : "false");

      const indicator = el("span", `indicator ${multiple ? "checkbox" : "radio"}`);
      const mark = el("span", "indicator-mark", multiple ? "✓" : "");
      indicator.append(mark);

      const meta = el("div", "resource-meta");
      meta.append(el("span", "resource-label", item.label));
      const subText = item.subtitle || (item.id !== item.label ? item.id : "");
      if (subText) meta.append(el("span", "resource-sub", subText));

      row.append(indicator, meta);
      row.addEventListener("click", () => toggleItem(item));
      listEl.append(row);
    }
  }

  searchInput.addEventListener("input", () => {
    filterQuery = searchInput.value;
    renderList();
  });

  // Manual resource ID fallback when discovery fails or returns empty.
  if (discoveryError || items.length === 0) {
    const manualBox = el("div", "manual-box");
    manualBox.append(el("span", "meta-label", `Add ${kindDesc.label} manually`));
    const row = el("div", "manual-row");
    const manualInput = el("input", "text-input");
    manualInput.type = "text";
    manualInput.placeholder = kindDesc.placeholder;
    manualInput.setAttribute("aria-label", `${kindDesc.label} ID`);

    const addManual = () => {
      const value = manualInput.value.trim();
      if (!value) return;
      let existing = items.find((i) => i.id === value);
      if (!existing) {
        existing = { id: value, label: value };
        items.unshift(existing);
      }
      if (!multiple) selectedMap.clear();
      selectedMap.set(existing.id, { kind, id: existing.id, label: existing.label });
      manualInput.value = "";
      renderList();
      updateFooter();
    };

    manualInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addManual();
      }
    });

    const addBtn = makeButton("Add", "secondary", addManual);
    row.append(manualInput, addBtn);
    manualBox.append(row);
    ctx.bodyEl.append(manualBox);
  }

  renderList();
  updateFooter();

  ctx.footerEl.replaceChildren(footerCount);
  const actions = el("div", "footer-actions");
  actions.append(cancelBtn);
  if (retryBtn) actions.append(retryBtn);
  actions.append(allowBtn);
  ctx.footerEl.append(actions);

  if (items.length > 0) {
    searchInput.focus();
  } else {
    const manualInput = ctx.bodyEl.querySelector<HTMLInputElement>(".text-input");
    (manualInput ?? allowBtn).focus();
  }
}
