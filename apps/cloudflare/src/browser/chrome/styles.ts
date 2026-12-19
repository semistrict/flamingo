export const CHROME_HEIGHT_PX = 40;

export const CHROME_STYLE = `
  :host {
    all: initial;
    color-scheme: inherit;
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: 40px;
    z-index: 2147483000;
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif);
    font-size: 13px;
    line-height: 1;
    color: var(--foreground, #f4f4f8);
  }
  * { box-sizing: border-box; }
  .bar {
    height: 40px;
    width: 100%;
    padding: 0 max(14px, env(safe-area-inset-right)) 0 max(14px, env(safe-area-inset-left));
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: color-mix(in oklch, var(--background, #0f101a) 94%, transparent);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border, rgba(255, 255, 255, 0.1));
    box-shadow: 0 1px 10px rgba(0, 0, 0, 0.18);
  }
  .left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--foreground, #f4f4f8);
    text-decoration: none;
    font-weight: 600;
    letter-spacing: -0.01em;
    padding: 5px 8px;
    border-radius: min(var(--radius, 7px), 8px);
    transition: background 120ms ease, color 120ms ease;
    white-space: nowrap;
  }
  .brand:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 8%, transparent);
    color: var(--foreground, #ffffff);
  }
  .brand-icon {
    font-size: 15px;
    line-height: 1;
  }
  .sep {
    color: color-mix(in oklch, var(--foreground, #ffffff) 30%, transparent);
    user-select: none;
  }
  .db-pill {
    display: block;
    min-width: 0;
    max-width: 260px;
    padding: 4px 9px;
    border-radius: 999px;
    background: color-mix(in oklch, var(--primary, #ff6b9d) 14%, transparent);
    border: 1px solid color-mix(in oklch, var(--primary, #ff6b9d) 36%, transparent);
    color: color-mix(in oklch, var(--primary, #ff6b9d) 78%, var(--foreground, #ffffff));
    font-weight: 500;
    font-size: 12px;
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    transition: background 120ms ease, border-color 120ms ease;
  }
  .db-pill:hover {
    background: color-mix(in oklch, var(--primary, #ff6b9d) 24%, transparent);
    border-color: color-mix(in oklch, var(--primary, #ff6b9d) 55%, transparent);
  }
  .star-btn {
    all: unset;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border-radius: 7px;
    color: var(--muted-foreground, #8b90ad);
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
    flex-shrink: 0;
    transition: background 120ms ease, color 120ms ease;
  }
  .star-btn:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 8%, transparent);
    color: color-mix(in oklch, var(--warning, #d97706) 75%, var(--foreground, #ffffff));
    color: light-dark(#b45309, #fbbf24);
  }
  .star-btn.starred {
    color: color-mix(in oklch, var(--warning, #d97706) 75%, var(--foreground, #ffffff));
    color: light-dark(#b45309, #fbbf24);
  }
  .right {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
  }
  .presence-btn {
    all: unset;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 4px 9px;
    border-radius: 999px;
    background: color-mix(in oklch, var(--foreground, #ffffff) 5%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
    color: var(--foreground, #d4d6e4);
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease;
  }
  .presence-btn:hover,
  .theme-btn:hover,
  .member-btn:hover,
  .copy-btn:hover,
  .conn-btn:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 10%, transparent);
    border-color: color-mix(in oklch, var(--foreground, #ffffff) 22%, transparent);
  }
  .presence-btn:focus-visible,
  .theme-btn:focus-visible,
  .member-btn:focus-visible,
  .copy-btn:focus-visible,
  .conn-btn:focus-visible,
  .star-btn:focus-visible,
  .conn-action:focus-visible,
  .conn-settings-link:focus-visible {
    outline: 2px solid var(--primary, #ff6b9d);
    outline-offset: 2px;
  }
  .theme-btn,
  .member-btn,
  .copy-btn,
  .conn-btn {
    all: unset;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 9px;
    border-radius: 999px;
    background: color-mix(in oklch, var(--foreground, #ffffff) 5%, transparent);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
    color: var(--foreground, #d4d6e4);
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .copy-btn.copied {
    background: color-mix(in oklch, var(--success, #10b981) 16%, transparent);
    border-color: color-mix(in oklch, var(--success, #10b981) 44%, transparent);
    color: color-mix(in oklch, var(--success, #10b981) 80%, var(--foreground, #ffffff));
    color: light-dark(#047857, #6ee7b7);
  }
  .conn-btn.active {
    background: color-mix(in oklch, var(--primary, #f472b6) 18%, transparent);
    border-color: color-mix(in oklch, var(--primary, #f472b6) 52%, transparent);
    color: var(--foreground, #ffffff);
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
  .member-btn.active {
    background: color-mix(in oklch, var(--warning, #fbbf24) 18%, transparent);
    border-color: color-mix(in oklch, var(--warning, #fbbf24) 48%, transparent);
    color: var(--warning, #fde68a);
  }
  .avatars {
    display: inline-flex;
    align-items: center;
  }
  .avatar {
    position: relative;
    width: 22px;
    height: 22px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 700;
    color: #0b0c14;
    border: 2px solid var(--background, #0f101a);
    margin-left: -6px;
    user-select: none;
    letter-spacing: -0.02em;
  }
  .avatar:first-child {
    margin-left: 0;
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
    min-width: 220px;
    max-width: min(290px, calc(100vw - 24px));
    background: var(--popover, #141624);
    color: var(--popover-foreground, #f4f4f8);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
    border-radius: min(var(--radius, 10px), 12px);
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.35);
    padding: 8px;
    display: none;
    flex-direction: column;
    gap: 4px;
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
  .pop-meta {
    font-size: 11px;
    color: var(--muted-foreground, #8b90ad);
    white-space: nowrap;
  }
  .conn-popover {
    min-width: 280px;
    max-width: min(360px, calc(100vw - 24px));
    max-height: min(400px, calc(100dvh - 56px));
    overflow-y: auto;
    gap: 6px;
    outline: none;
  }
  .conn-loading {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 6px;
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
    gap: 8px;
    padding: 8px 6px;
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
    gap: 10px;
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
    padding: 6px 6px 2px;
    border-top: 1px solid var(--border, rgba(255, 255, 255, 0.08));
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
  @media (max-width: 720px) {
    .brand-text, .avatars, .label { display: none; }
    .right { gap: 6px; }
    .presence-btn { padding: 8px; }
  }
  @media (max-width: 620px) {
    .theme-text, .copy-text, .conn-text { display: none; }
  }
  @media (max-width: 520px) {
    .bar {
      padding: 0 max(8px, env(safe-area-inset-right)) 0 max(8px, env(safe-area-inset-left));
      gap: 6px;
    }
    .right { gap: 4px; }
    .brand {
      padding: 4px 5px;
    }
    .sep, .member-prefix { display: none; }
    .member-btn { text-transform: capitalize; }
    .db-pill { padding: 4px 5px; }
    .theme-btn, .member-btn, .copy-btn, .conn-btn { padding: 4px 5px; }
    .left { flex: 1; container-type: inline-size; }
  }
  @media (max-width: 470px) {
    .copy-btn { display: none; }
  }
  @container (max-width: 94px) {
    .sep, .db-pill { display: none; }
  }
`;
