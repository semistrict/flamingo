export const CHROME_HEIGHT_PX = 40;
export const CHROME_PILL_HEIGHT_PX = 28;

export const CHROME_STYLE = `
  :host {
    all: initial;
    color-scheme: inherit;
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: ${CHROME_HEIGHT_PX}px;
    z-index: 2147483000;
    pointer-events: none;
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif);
    font-size: 13px;
    line-height: 1;
    color: var(--foreground, #f4f4f8);
  }
  * { box-sizing: border-box; }
  .bar {
    height: ${CHROME_HEIGHT_PX}px;
    width: 100%;
    padding: 0 max(14px, env(safe-area-inset-right)) 0 max(14px, env(safe-area-inset-left));
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    pointer-events: auto;
    background: color-mix(in oklch, var(--background, #0f101a) 94%, transparent);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border, rgba(255, 255, 255, 0.1));
    box-shadow: 0 1px 10px rgba(0, 0, 0, 0.18);
    transform: translateY(0);
    transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 200ms cubic-bezier(0.22, 1, 0.36, 1);
    will-change: transform;
  }
  .bar.collapsed {
    transform: translateY(-100%);
    box-shadow: none;
    pointer-events: none;
  }
  .reveal-strip {
    display: none;
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: 8px;
    z-index: 2147483001;
    background: transparent;
    pointer-events: none;
  }
  .reveal-strip::before {
    content: "";
    display: block;
    width: 100%;
    height: 3px;
    background: color-mix(in oklch, var(--primary, #ff6b9d) 55%, transparent);
    pointer-events: none;
  }
  .reveal-strip.active {
    display: block;
    pointer-events: auto;
    cursor: ns-resize;
  }
  .left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .right {
    position: relative;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  /* Shared 28px uniform pill geometry across every top-bar control */
  .brand,
  .db-pill,
  .star-btn,
  .member-banner-pill,
  .copy-btn,
  .presence-btn,
  .menu-btn {
    box-sizing: border-box;
    height: ${CHROME_PILL_HEIGHT_PX}px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0 10px;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
    flex-shrink: 0;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .brand {
    color: var(--foreground, #f4f4f8);
    text-decoration: none;
    font-weight: 600;
    letter-spacing: -0.01em;
    padding: 0 9px;
    border: 1px solid transparent;
  }
  .brand:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 8%, transparent);
    color: var(--foreground, #ffffff);
  }
  .brand-icon {
    font-size: 14px;
    line-height: 1;
  }
  .sep {
    color: color-mix(in oklch, var(--foreground, #ffffff) 30%, transparent);
    user-select: none;
    flex-shrink: 0;
  }
  .db-pill {
    min-width: 0;
    max-width: 260px;
    flex-shrink: 1;
    background: color-mix(in oklch, var(--primary, #ff6b9d) 14%, transparent);
    border: 1px solid color-mix(in oklch, var(--primary, #ff6b9d) 36%, transparent);
    color: color-mix(in oklch, var(--primary, #ff6b9d) 78%, var(--foreground, #ffffff));
    font-weight: 500;
    text-decoration: none;
  }
  .db-pill-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .db-pill:hover {
    background: color-mix(in oklch, var(--primary, #ff6b9d) 24%, transparent);
    border-color: color-mix(in oklch, var(--primary, #ff6b9d) 55%, transparent);
  }
  .star-btn,
  .member-banner-pill,
  .copy-btn,
  .presence-btn,
  .menu-btn {
    all: unset;
    box-sizing: border-box;
    height: ${CHROME_PILL_HEIGHT_PX}px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0 10px;
    font-size: 12px;
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    flex-shrink: 0;
    background: color-mix(in oklch, var(--foreground, #ffffff) 5%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
    color: var(--foreground, #d4d6e4);
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .star-btn,
  .menu-btn {
    width: ${CHROME_PILL_HEIGHT_PX}px;
    padding: 0;
    justify-content: center;
  }
  .star-btn {
    color: var(--muted-foreground, #8b90ad);
    font-size: 14px;
  }
  .star-btn:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 10%, transparent);
    border-color: color-mix(in oklch, var(--foreground, #ffffff) 22%, transparent);
    color: color-mix(in oklch, var(--warning, #d97706) 75%, var(--foreground, #ffffff));
    color: light-dark(#b45309, #fbbf24);
  }
  .star-btn.starred {
    color: color-mix(in oklch, var(--warning, #d97706) 75%, var(--foreground, #ffffff));
    color: light-dark(#b45309, #fbbf24);
    background: color-mix(in oklch, var(--warning, #d97706) 12%, transparent);
    border-color: color-mix(in oklch, var(--warning, #d97706) 32%, transparent);
  }
  .copy-btn:hover,
  .presence-btn:hover,
  .menu-btn:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 10%, transparent);
    border-color: color-mix(in oklch, var(--foreground, #ffffff) 22%, transparent);
  }
  .menu-btn.active {
    background: color-mix(in oklch, var(--primary, #f472b6) 18%, transparent);
    border-color: color-mix(in oklch, var(--primary, #f472b6) 52%, transparent);
    color: var(--foreground, #ffffff);
  }
  .copy-btn.copied {
    background: color-mix(in oklch, var(--success, #10b981) 16%, transparent);
    border-color: color-mix(in oklch, var(--success, #10b981) 44%, transparent);
    color: color-mix(in oklch, var(--success, #10b981) 80%, var(--foreground, #ffffff));
    color: light-dark(#047857, #6ee7b7);
  }
  .member-banner-pill {
    background: color-mix(in oklch, var(--warning, #d97706) 16%, transparent);
    border-color: color-mix(in oklch, var(--warning, #d97706) 44%, transparent);
    color: color-mix(in oklch, var(--warning, #d97706) 82%, var(--foreground, #ffffff));
    color: light-dark(#92400e, #fcd34d);
  }
  .member-banner-pill:hover {
    background: color-mix(in oklch, var(--warning, #d97706) 24%, transparent);
    border-color: color-mix(in oklch, var(--warning, #d97706) 62%, transparent);
  }
  .member-banner-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: currentColor;
    flex-shrink: 0;
  }
  .brand:focus-visible,
  .db-pill:focus-visible,
  .star-btn:focus-visible,
  .member-banner-pill:focus-visible,
  .copy-btn:focus-visible,
  .presence-btn:focus-visible,
  .menu-btn:focus-visible,
  .appearance-opt:focus-visible,
  .menu-toggle-row:focus-visible,
  .menu-link-row:focus-visible,
  .conn-action:focus-visible,
  .conn-settings-link:focus-visible {
    outline: 2px solid var(--primary, #ff6b9d);
    outline-offset: 2px;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
  .avatars {
    display: inline-flex;
    align-items: center;
  }
  .avatar {
    position: relative;
    width: 20px;
    height: 20px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 9.5px;
    font-weight: 700;
    color: #0b0c14;
    border: 1.5px solid var(--background, #0f101a);
    margin-left: -6px;
    user-select: none;
    letter-spacing: -0.02em;
  }
  .avatar:first-child {
    margin-left: 0;
  }
  .avatar.is-agent {
    border-radius: 5px;
    box-shadow: 0 0 0 1px color-mix(in oklch, var(--primary, #ff6b9d) 65%, transparent);
    font-size: 9px;
    letter-spacing: -0.01em;
  }
  .avatar.overflow {
    background: var(--secondary, #2b2d42);
    color: var(--secondary-foreground, #e4e6f0);
    font-size: 9px;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--muted-foreground, #6b7280);
    flex-shrink: 0;
  }
  .dot.live {
    background: var(--success, #34d399);
    box-shadow: 0 0 0 2px color-mix(in oklch, var(--success, #34d399) 24%, transparent);
  }
  .dot.connecting {
    background: var(--warning, #fbbf24);
  }
  .label {
    font-size: 12px;
    color: var(--foreground, #d4d6e4);
    white-space: nowrap;
  }
  .popover {
    position: absolute;
    top: 34px;
    right: 0;
    min-width: 240px;
    max-width: min(328px, calc(100vw - 24px));
    background: var(--popover, #141624);
    color: var(--popover-foreground, #f4f4f8);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
    border-radius: min(var(--radius, 10px), 12px);
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.35);
    padding: 8px;
    display: none;
    flex-direction: column;
    gap: 4px;
    outline: none;
  }
  .popover.open {
    display: flex;
  }
  .pop-title {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted-foreground, #8b90ad);
    padding: 4px 6px 6px;
    border-bottom: 1px solid var(--border, rgba(255, 255, 255, 0.08));
    margin-bottom: 2px;
  }
  .pop-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 6px;
    border-radius: 6px;
  }
  .pop-row .avatar {
    margin-left: 0;
    border-color: var(--popover, #141624);
  }
  .pop-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--popover-foreground, #f4f4f8);
  }
  .pop-identity {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .pop-name-row {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .pop-name-row .pop-name {
    flex: 0 1 auto;
    font-weight: 600;
  }
  .pop-agent-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 5px;
    border-radius: 4px;
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    line-height: 1.25;
    flex-shrink: 0;
    background: color-mix(in oklch, var(--primary, #ff6b9d) 16%, transparent);
    border: 1px solid color-mix(in oklch, var(--primary, #ff6b9d) 38%, transparent);
    color: color-mix(in oklch, var(--primary, #ff6b9d) 78%, var(--popover-foreground, #f4f4f8));
  }
  .pop-controller {
    font-size: 11px;
    line-height: 1.25;
    color: var(--muted-foreground, #8b90ad);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pop-meta {
    font-size: 11px;
    color: var(--muted-foreground, #8b90ad);
    white-space: nowrap;
  }
  .pop-route {
    font-size: 10.5px;
    color: var(--muted-foreground, #8b90ad);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 96px;
  }
  .pop-follow-btn {
    all: unset;
    box-sizing: border-box;
    padding: 3px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.25;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    background: color-mix(in oklab, var(--foreground, #ffffff) 7%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
    color: var(--popover-foreground, #f4f4f8);
    transition: background 110ms ease, border-color 110ms ease;
  }
  .pop-follow-btn:hover {
    background: color-mix(in oklab, var(--foreground, #ffffff) 13%, transparent);
  }
  .pop-follow-btn.active {
    background: color-mix(in oklab, var(--follow-color, #38bdf8) 22%, transparent);
    border-color: color-mix(in oklab, var(--follow-color, #38bdf8) 65%, transparent);
    color: var(--popover-foreground, #f4f4f8);
  }
  .pop-follow-btn:focus-visible,
  .pop-collab-btn:focus-visible,
  .pop-collab-toggle:focus-visible,
  .following-pill:focus-visible {
    outline: 2px solid var(--primary, #ff6b9d);
    outline-offset: 2px;
  }
  .pop-collab-section {
    margin-top: 4px;
    padding-top: 6px;
    border-top: 1px solid var(--border, rgba(255, 255, 255, 0.08));
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .pop-collab-toggle {
    all: unset;
    box-sizing: border-box;
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 6px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 500;
    color: var(--popover-foreground, #f4f4f8);
    cursor: pointer;
    transition: background 110ms ease;
  }
  .pop-collab-toggle:hover {
    background: color-mix(in oklab, var(--foreground, #ffffff) 7%, transparent);
  }
  .pop-collab-switch {
    position: relative;
    width: 28px;
    height: 16px;
    border-radius: 999px;
    flex-shrink: 0;
    background: color-mix(in oklab, var(--foreground, #ffffff) 18%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
    transition: background 140ms ease, border-color 140ms ease;
  }
  .pop-collab-switch.on {
    background: var(--primary, #ff6b9d);
    border-color: color-mix(in oklab, var(--primary, #ff6b9d) 80%, #000000);
  }
  .pop-collab-thumb {
    position: absolute;
    top: 1.5px;
    left: 1.5px;
    width: 11px;
    height: 11px;
    border-radius: 999px;
    background: #ffffff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 140ms ease;
  }
  .pop-collab-switch.on .pop-collab-thumb {
    transform: translateX(12px);
  }
  .pop-collab-actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 5px;
  }
  .pop-collab-btn {
    all: unset;
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 5px 8px;
    border-radius: 7px;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--popover-foreground, #f4f4f8);
    background: color-mix(in oklab, var(--foreground, #ffffff) 5%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
    cursor: pointer;
    transition: background 110ms ease, border-color 110ms ease;
  }
  .pop-collab-btn:hover {
    background: color-mix(in oklab, var(--foreground, #ffffff) 11%, transparent);
  }
  .pop-kbd {
    font-size: 10px;
    font-weight: 600;
    padding: 1px 5px;
    border-radius: 4px;
    color: var(--muted-foreground, #8b90ad);
    background: color-mix(in oklab, var(--foreground, #ffffff) 9%, transparent);
  }
  .pop-followers-note {
    font-size: 11px;
    color: var(--muted-foreground, #8b90ad);
    padding: 2px 6px;
  }
  .following-pill {
    all: unset;
    box-sizing: border-box;
    height: ${CHROME_PILL_HEIGHT_PX}px;
    border-radius: 999px;
    display: none;
    align-items: center;
    gap: 6px;
    padding: 0 10px;
    font-size: 12px;
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    flex-shrink: 0;
    background: color-mix(in oklab, var(--follow-color, #38bdf8) 18%, transparent);
    border: 1px solid color-mix(in oklab, var(--follow-color, #38bdf8) 55%, transparent);
    color: var(--foreground, #f4f4f8);
    transition: background 120ms ease, border-color 120ms ease;
  }
  .following-pill.active {
    display: inline-flex;
  }
  .following-pill:hover {
    background: color-mix(in oklab, var(--follow-color, #38bdf8) 28%, transparent);
  }
  .following-pill-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--follow-color, #38bdf8);
    flex-shrink: 0;
  }
  /* Unified Page Menu popover */
  .menu-popover {
    min-width: 280px;
    max-width: min(340px, calc(100vw - 24px));
    max-height: min(480px, calc(100dvh - 56px));
    overflow-y: auto;
    padding: 10px;
    gap: 10px;
  }
  .menu-section {
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .menu-section + .menu-section {
    padding-top: 10px;
    border-top: 1px solid var(--border, rgba(255, 255, 255, 0.09));
  }
  .menu-section-title {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted-foreground, #8b90ad);
    padding: 0 2px;
  }
  .appearance-seg {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 3px;
    padding: 3px;
    border-radius: 9px;
    background: color-mix(in oklch, var(--foreground, #ffffff) 5%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.09));
  }
  .appearance-opt {
    all: unset;
    box-sizing: border-box;
    height: 28px;
    border-radius: 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    font-size: 12px;
    font-weight: 500;
    line-height: 1;
    color: var(--muted-foreground, #8b90ad);
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease, box-shadow 120ms ease;
  }
  .appearance-opt:hover {
    color: var(--popover-foreground, #f4f4f8);
    background: color-mix(in oklch, var(--foreground, #ffffff) 6%, transparent);
  }
  .appearance-opt.active {
    background: color-mix(in oklch, var(--foreground, #ffffff) 12%, var(--popover, #141624));
    color: var(--popover-foreground, #f4f4f8);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.16);
  }
  .menu-toggle-row,
  .menu-link-row {
    all: unset;
    box-sizing: border-box;
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 9px;
    border-radius: 8px;
    background: color-mix(in oklch, var(--foreground, #ffffff) 4%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.08));
    color: var(--popover-foreground, #f4f4f8);
    cursor: pointer;
    text-decoration: none;
    transition: background 120ms ease, border-color 120ms ease;
  }
  .menu-toggle-row:hover,
  .menu-link-row:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 9%, transparent);
    border-color: color-mix(in oklch, var(--foreground, #ffffff) 18%, transparent);
  }
  .menu-toggle-row.active {
    background: color-mix(in oklch, var(--warning, #d97706) 13%, transparent);
    border-color: color-mix(in oklch, var(--warning, #d97706) 38%, transparent);
  }
  .menu-toggle-copy {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .menu-toggle-label,
  .menu-link-label {
    font-size: 12.5px;
    font-weight: 600;
    line-height: 1.2;
    color: var(--popover-foreground, #f4f4f8);
  }
  .menu-toggle-desc {
    font-size: 11px;
    line-height: 1.35;
    color: var(--muted-foreground, #8b90ad);
  }
  .menu-switch {
    position: relative;
    width: 32px;
    height: 18px;
    border-radius: 999px;
    flex-shrink: 0;
    background: color-mix(in oklch, var(--foreground, #ffffff) 16%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
    transition: background 140ms ease, border-color 140ms ease;
  }
  .menu-switch.on {
    background: var(--warning, #d97706);
    border-color: color-mix(in oklch, var(--warning, #d97706) 80%, #000000);
  }
  .menu-switch-thumb {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 12px;
    height: 12px;
    border-radius: 999px;
    background: #ffffff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 140ms ease;
  }
  .menu-switch.on .menu-switch-thumb {
    transform: translateX(14px);
  }
  .conn-body {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .conn-loading {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 4px;
    font-size: 12px;
    color: var(--muted-foreground, #8b90ad);
  }
  .conn-spinner {
    width: 13px;
    height: 13px;
    border-radius: 999px;
    border: 2px solid color-mix(in oklch, var(--foreground, #ffffff) 20%, transparent);
    border-top-color: var(--primary, #ff6b9d);
    animation: conn-spin 680ms linear infinite;
    flex-shrink: 0;
  }
  @keyframes conn-spin {
    to { transform: rotate(360deg); }
  }
  .conn-error {
    padding: 7px 9px;
    border-radius: 7px;
    font-size: 12px;
    line-height: 1.4;
    background: color-mix(in oklch, var(--destructive, #ef4444) 12%, transparent);
    border: 1px solid color-mix(in oklch, var(--destructive, #ef4444) 34%, transparent);
    color: light-dark(#b91c1c, #fca5a5);
    overflow-wrap: anywhere;
  }
  .conn-empty {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    padding: 4px 2px;
  }
  .conn-empty-text {
    margin: 0;
    font-size: 12px;
    line-height: 1.45;
    color: var(--muted-foreground, #8b90ad);
  }
  .conn-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .conn-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 8px;
    border-radius: 8px;
    background: color-mix(in oklch, var(--foreground, #ffffff) 4%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.08));
  }
  .conn-meta {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    flex: 1;
  }
  .conn-name-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
  }
  .conn-name {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--popover-foreground, #f4f4f8);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 100%;
  }
  .conn-hosts {
    font-size: 11px;
    color: var(--muted-foreground, #8b90ad);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .conn-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1.25;
    white-space: nowrap;
    border: 1px solid transparent;
  }
  .conn-badge.personal {
    background: color-mix(in oklch, var(--success, #10b981) 16%, transparent);
    border-color: color-mix(in oklch, var(--success, #10b981) 40%, transparent);
    color: light-dark(#047857, #6ee7b7);
  }
  .conn-badge.org {
    background: color-mix(in oklch, var(--primary, #38bdf8) 14%, transparent);
    border-color: color-mix(in oklch, var(--primary, #38bdf8) 34%, transparent);
    color: color-mix(in oklch, var(--primary, #38bdf8) 78%, var(--popover-foreground, #f4f4f8));
  }
  .conn-badge.action {
    background: color-mix(in oklch, var(--warning, #d97706) 16%, transparent);
    border-color: color-mix(in oklch, var(--warning, #d97706) 40%, transparent);
    color: light-dark(#b45309, #fcd34d);
  }
  .conn-badge.setup {
    background: color-mix(in oklch, var(--foreground, #ffffff) 8%, transparent);
    border-color: var(--border, rgba(255, 255, 255, 0.14));
    color: var(--muted-foreground, #8b90ad);
  }
  .conn-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .conn-action {
    all: unset;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 5px 9px;
    border-radius: 7px;
    font-size: 11.5px;
    font-weight: 600;
    line-height: 1.2;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
    background: color-mix(in oklch, var(--foreground, #ffffff) 6%, transparent);
    color: var(--popover-foreground, #f4f4f8);
    transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
  }
  .conn-action:hover:not(:disabled) {
    background: color-mix(in oklch, var(--foreground, #ffffff) 12%, transparent);
  }
  .conn-action.primary {
    background: color-mix(in oklch, var(--primary, #ff6b9d) 18%, transparent);
    border-color: color-mix(in oklch, var(--primary, #ff6b9d) 45%, transparent);
    color: color-mix(in oklch, var(--primary, #ff6b9d) 82%, var(--popover-foreground, #ffffff));
  }
  .conn-action.primary:hover:not(:disabled) {
    background: color-mix(in oklch, var(--primary, #ff6b9d) 28%, transparent);
  }
  .conn-action.danger {
    color: light-dark(#b91c1c, #fca5a5);
    border-color: color-mix(in oklch, var(--destructive, #ef4444) 34%, transparent);
    background: color-mix(in oklch, var(--destructive, #ef4444) 10%, transparent);
  }
  .conn-action.danger:hover:not(:disabled) {
    background: color-mix(in oklch, var(--destructive, #ef4444) 18%, transparent);
  }
  .conn-action:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .conn-footer {
    padding: 4px 2px 0;
    display: flex;
    justify-content: flex-end;
  }
  .conn-settings-link {
    font-size: 11.5px;
    color: var(--muted-foreground, #8b90ad);
    text-decoration: none;
    border-radius: 5px;
    padding: 2px 4px;
    transition: color 120ms ease, background 120ms ease;
  }
  .conn-settings-link:hover {
    color: var(--popover-foreground, #f4f4f8);
    background: color-mix(in oklch, var(--foreground, #ffffff) 7%, transparent);
  }
  @media (prefers-reduced-motion: reduce) {
    .bar {
      transition: none;
    }
  }
  @media (max-width: 720px) {
    .brand-text, .avatars, .label { display: none; }
    .brand { width: ${CHROME_PILL_HEIGHT_PX}px; padding: 0; justify-content: center; }
    .presence-btn { width: ${CHROME_PILL_HEIGHT_PX}px; padding: 0; justify-content: center; }
    .right { gap: 6px; }
  }
  @media (max-width: 620px) {
    .copy-text { display: none; }
    .copy-btn { width: ${CHROME_PILL_HEIGHT_PX}px; padding: 0; justify-content: center; }
  }
  @media (max-width: 520px) {
    .bar {
      padding: 0 max(8px, env(safe-area-inset-right)) 0 max(8px, env(safe-area-inset-left));
      gap: 6px;
    }
    .right { gap: 4px; }
    .sep, .member-banner-word { display: none; }
    .db-pill { padding: 0 8px; }
    .member-banner-pill { padding: 0 8px; }
    .left { flex: 1; container-type: inline-size; }
  }
  @media (max-width: 420px) {
    .copy-btn { display: none; }
  }
  @container (max-width: 94px) {
    .sep, .db-pill { display: none; }
  }
`;
