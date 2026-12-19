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
  .member-btn:hover {
    background: color-mix(in oklch, var(--foreground, #ffffff) 10%, transparent);
    border-color: color-mix(in oklch, var(--foreground, #ffffff) 22%, transparent);
  }
  .theme-btn,
  .member-btn {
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
    transition: background 120ms ease, border-color 120ms ease;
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
  @media (max-width: 720px) {
    .brand-text, .avatars, .label { display: none; }
    .right { gap: 6px; }
    .presence-btn { padding: 8px; }
  }
  @media (max-width: 620px) {
    .theme-text { display: none; }
  }
  @media (max-width: 520px) {
    .bar {
      padding: 0 max(10px, env(safe-area-inset-right)) 0 max(10px, env(safe-area-inset-left));
      gap: 8px;
    }
    .brand {
      padding: 4px 6px;
    }
    .sep, .member-prefix { display: none; }
    .member-btn { text-transform: capitalize; }
    .db-pill { padding: 4px 6px; }
    .theme-btn, .member-btn { padding: 4px 6px; }
    .left { flex: 1; container-type: inline-size; }
  }
  @container (max-width: 94px) {
    .sep, .db-pill { display: none; }
  }
`;
