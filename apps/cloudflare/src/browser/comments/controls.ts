import { CONTROLS_CSS, COMMENTS_LAYER_CSS, ICONS, svgIcon } from "./styles.ts";

export interface CommentsControls {
  readonly hostShadow: ShadowRoot;
  setOpen(open: boolean): void;
  setBadgeCount(openOnRoute: number): void;
}

export function mountCommentsControls(onToggle: () => void): CommentsControls {
  const controlsHost = document.createElement("flamingo-comments-control");
  controlsHost.setAttribute("slot", "actions");
  const controlsShadow = controlsHost.attachShadow({ mode: "open" });
  const controlsStyle = document.createElement("style");
  controlsStyle.textContent = CONTROLS_CSS;

  const topbarBtn = document.createElement("button");
  topbarBtn.type = "button";
  topbarBtn.className = "btn";
  topbarBtn.title = "Comments";
  topbarBtn.append(svgIcon(ICONS.comment, 14));
  const btnLabel = document.createElement("span");
  btnLabel.className = "btn-label";
  btnLabel.textContent = "Comments";
  const badgeEl = document.createElement("span");
  badgeEl.className = "badge zero";
  badgeEl.textContent = "0";
  topbarBtn.append(btnLabel, badgeEl);
  topbarBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onToggle();
  });
  controlsShadow.append(controlsStyle, topbarBtn);

  const chromeHost = document.querySelector("flamingo-chrome");
  if (chromeHost) {
    chromeHost.appendChild(controlsHost);
  }

  const hostEl = document.createElement("flamingo-comments-layer");
  hostEl.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147482995;display:block;";
  const hostShadow = hostEl.attachShadow({ mode: "open" });
  const hostStyle = document.createElement("style");
  hostStyle.textContent = COMMENTS_LAYER_CSS;
  hostShadow.append(hostStyle);
  document.body.appendChild(hostEl);

  return {
    hostShadow,
    setOpen(open) {
      topbarBtn.classList.toggle("active", open);
      const targetChrome = chromeHost ?? document.querySelector("flamingo-chrome");
      targetChrome?.dispatchEvent(
        new CustomEvent("flamingo:chrome-pin", { detail: { key: "comments", pinned: open } }),
      );
    },
    setBadgeCount(openOnRoute) {
      badgeEl.textContent = String(openOnRoute);
      badgeEl.className = `badge${openOnRoute === 0 ? " zero" : ""}`;
    },
  };
}
