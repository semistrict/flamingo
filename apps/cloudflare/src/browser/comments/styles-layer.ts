export const COMMENTS_SIDEBAR_WIDTH_PX = 360;

export const COMMENTS_LAYER_CSS = `
  :host {
    all: initial;
    color-scheme: inherit;
    font-family: var(--font-sans, "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    font-size: 13px;
    line-height: 1.45;
    color: var(--foreground, oklch(0.955 0.008 264));
    -webkit-font-smoothing: antialiased;
  }
  * { box-sizing: border-box; }
  .sidebar-shell {
    position: fixed; top: var(--flamingo-chrome-height, 0px); right: 0; bottom: 0;
    width: ${COMMENTS_SIDEBAR_WIDTH_PX}px; max-width: 94vw;
    background: var(--background, oklch(0.145 0.014 264));
    color: var(--foreground, oklch(0.955 0.008 264));
    border-left: 1px solid var(--border, oklch(0.29 0.024 264));
    pointer-events: auto; display: flex; flex-direction: column;
    transform: translateX(100%);
    transition: transform 180ms cubic-bezier(0.2, 0, 0, 1), box-shadow 180ms;
    overflow: hidden;
  }
  .sidebar-shell.open { transform: translateX(0); }
  /* Over the page, where there is no room beside it. Closed, its shadow would still fall on the page. */
  @media (max-width: 819px) {
    .sidebar-shell.open { box-shadow: -12px 0 36px rgba(0, 0, 0, 0.3); }
  }
  .drawer-header {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 11px 14px; border-bottom: 1px solid var(--border, oklch(0.29 0.024 264));
  }
  .drawer-title { font-size: 13px; font-weight: 600; letter-spacing: -0.01em; }
  .drawer-actions { display: flex; align-items: center; gap: 4px; }
  .ghost-btn {
    all: unset; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    height: 26px; min-width: 26px; padding: 0 7px; border-radius: min(var(--radius, 0.625rem), 7px);
    color: var(--muted-foreground, oklch(0.68 0.024 264)); font-family: inherit; font-size: 12px;
    font-weight: 500; cursor: pointer; transition: background 110ms ease, color 110ms ease;
  }
  .ghost-btn:hover { background: var(--accent, oklch(0.26 0.026 264)); color: var(--accent-foreground, var(--foreground)); }
  .ghost-btn.icon-only { padding: 0; width: 26px; }
  .btn-secondary {
    all: unset; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    padding: 4px 10px; border-radius: min(var(--radius, 0.625rem), 7px);
    background: var(--secondary, oklch(0.24 0.022 264)); border: 1px solid var(--border, oklch(0.29 0.024 264));
    color: var(--secondary-foreground, var(--foreground)); font-family: inherit; font-size: 12px;
    font-weight: 500; cursor: pointer;
  }
  .btn-secondary:hover { background: var(--accent, oklch(0.26 0.026 264)); }
  .btn-primary {
    all: unset; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    padding: 4px 11px; border-radius: min(var(--radius, 0.625rem), 7px);
    background: var(--primary, oklch(0.69 0.21 355)); color: var(--primary-foreground, #fff);
    font-family: inherit; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .btn-primary:hover { opacity: 0.9; }
  .btn-primary:disabled { opacity: 0.45; cursor: default; }
  .drawer-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 7px 14px; border-bottom: 1px solid color-mix(in oklch, var(--border, oklch(0.29 0.024 264)) 70%, transparent);
  }
  .tabs {
    display: inline-flex; align-items: center; gap: 2px; padding: 2px;
    border-radius: min(var(--radius, 0.625rem), 8px); background: var(--muted, oklch(0.22 0.018 264));
  }
  .tab {
    all: unset; padding: 3px 9px; border-radius: calc(min(var(--radius, 0.625rem), 8px) - 2px);
    font-family: inherit; font-size: 11.5px; font-weight: 500;
    color: var(--muted-foreground, oklch(0.68 0.024 264)); cursor: pointer;
  }
  .tab:hover { color: var(--foreground); }
  .tab.active {
    background: var(--card, oklch(0.185 0.018 264)); color: var(--card-foreground, var(--foreground));
    box-shadow: 0 1px 2px rgba(0,0,0,0.14);
  }
  .scope-btn {
    all: unset; font-family: inherit; font-size: 11.5px; font-weight: 500;
    color: var(--muted-foreground, oklch(0.68 0.024 264)); cursor: pointer;
    padding: 3px 7px; border-radius: min(var(--radius, 0.625rem), 6px);
  }
  .scope-btn:hover { background: var(--accent, oklch(0.26 0.026 264)); color: var(--accent-foreground, var(--foreground)); }
  .drawer-list { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
  .empty {
    padding: 36px 20px; text-align: center; color: var(--muted-foreground, oklch(0.68 0.024 264));
    font-size: 12.5px; line-height: 1.55; display: flex; flex-direction: column; align-items: center; gap: 8px;
  }
  .empty-icon {
    width: 34px; height: 34px; border-radius: 999px; background: var(--muted, oklch(0.22 0.018 264));
    display: inline-flex; align-items: center; justify-content: center;
  }
  .card {
    background: var(--card, oklch(0.185 0.018 264)); color: var(--card-foreground, var(--foreground));
    border: 1px solid var(--border, oklch(0.29 0.024 264)); border-radius: var(--radius, 0.625rem);
    padding: 12px; display: flex; flex-direction: column; gap: 10px; cursor: pointer;
    transition: border-color 140ms ease, box-shadow 140ms ease;
  }
  .card:hover { border-color: color-mix(in oklch, var(--primary, #f472b6) 35%, var(--border, #444)); }
  .card.active {
    border-color: color-mix(in oklch, var(--primary, #f472b6) 60%, var(--border, #444));
    box-shadow: 0 0 0 1px color-mix(in oklch, var(--primary, #f472b6) 20%, transparent);
  }
  .card-anchor {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    font-size: 11.5px; color: var(--muted-foreground, oklch(0.68 0.024 264));
    border-left: 2px solid var(--warning, oklch(0.77 0.16 70)); padding: 2px 8px; border-radius: 0 4px 4px 0;
    background: color-mix(in oklch, var(--warning, #fbbf24) 8%, transparent);
  }
  .card-anchor.point { border-left-color: var(--primary, oklch(0.69 0.21 355)); background: color-mix(in oklch, var(--primary, #f472b6) 9%, transparent); }
  .card-anchor.page { border-left-color: var(--info, oklch(0.68 0.16 250)); background: color-mix(in oklch, var(--info, #38bdf8) 8%, transparent); }
  .anchor-left { display: inline-flex; align-items: center; gap: 5px; min-width: 0; flex: 1; }
  .anchor-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .detached-tag {
    font-size: 10px; font-weight: 500; color: var(--warning, oklch(0.77 0.16 70));
    background: color-mix(in oklch, var(--warning, #fbbf24) 15%, transparent);
    padding: 1px 6px; border-radius: 999px; flex-shrink: 0;
  }
  .msg { position: relative; display: flex; flex-direction: column; gap: 5px; }
  .msg-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 22px; }
  .msg-author { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .avatar {
    width: 21px; height: 21px; border-radius: 999px; display: inline-flex; align-items: center;
    justify-content: center; font-size: 9.5px; font-weight: 700;
    color: var(--primary-foreground, #fff); flex-shrink: 0; letter-spacing: -0.02em;
  }
  .author-name { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .agent-pill {
    font-size: 9.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
    padding: 1px 5px; border-radius: 999px;
    background: color-mix(in oklch, var(--primary, #f472b6) 16%, transparent);
    color: var(--primary, oklch(0.69 0.21 355));
    border: 1px solid color-mix(in oklch, var(--primary, #f472b6) 32%, transparent); flex-shrink: 0;
  }
  .time { font-size: 11px; color: var(--muted-foreground, oklch(0.68 0.024 264)); flex-shrink: 0; }
  .msg-tools {
    position: absolute; top: -4px; right: -2px; display: inline-flex; align-items: center; gap: 1px; padding: 2px;
    border-radius: min(var(--radius, 0.625rem), 7px);
    background: var(--popover, oklch(0.195 0.02 264)); border: 1px solid var(--border, oklch(0.29 0.024 264));
    box-shadow: 0 4px 12px rgba(0,0,0,0.16); opacity: 0; pointer-events: none; transition: opacity 100ms ease;
  }
  .msg:hover .msg-tools, .msg:focus-within .msg-tools { opacity: 1; pointer-events: auto; }
  .tool-btn {
    all: unset; width: 22px; height: 22px; border-radius: calc(min(var(--radius, 0.625rem), 7px) - 2px);
    display: inline-flex; align-items: center; justify-content: center;
    color: var(--muted-foreground, oklch(0.68 0.024 264)); cursor: pointer;
  }
  .tool-btn:hover { background: var(--accent, oklch(0.26 0.026 264)); color: var(--accent-foreground, var(--popover-foreground)); }
  .tool-btn.resolve:hover { color: var(--success, oklch(0.72 0.17 155)); background: color-mix(in oklch, var(--success, #34d399) 14%, transparent); }
  .tool-btn.danger:hover { color: var(--destructive, oklch(0.64 0.21 18)); background: color-mix(in oklch, var(--destructive, #fb7185) 14%, transparent); }
  .msg-body { font-size: 13px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; padding-left: 28px; }
  .mention { padding: 0 4px; border-radius: 4px; font-weight: 500; background: color-mix(in oklch, var(--info, #38bdf8) 15%, transparent); color: var(--info, oklch(0.68 0.16 250)); }
  .mention.agent { background: color-mix(in oklch, var(--primary, #f472b6) 16%, transparent); color: var(--primary, oklch(0.69 0.21 355)); }
  .reactions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding-left: 28px; margin-top: 2px; }
  .react-pill {
    all: unset; display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 999px;
    font-family: inherit; font-size: 11.5px; font-variant-numeric: tabular-nums;
    background: var(--secondary, oklch(0.24 0.022 264)); border: 1px solid var(--border, oklch(0.29 0.024 264));
    color: var(--secondary-foreground, var(--foreground)); cursor: pointer;
  }
  .react-pill:hover { background: var(--accent, oklch(0.26 0.026 264)); }
  .react-pill.mine {
    background: color-mix(in oklch, var(--primary, #f472b6) 15%, transparent);
    border-color: color-mix(in oklch, var(--primary, #f472b6) 45%, transparent);
  }
  .react-add {
    all: unset; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px;
    border-radius: 999px; color: var(--muted-foreground, oklch(0.68 0.024 264)); cursor: pointer;
  }
  .react-add:hover { background: var(--accent, oklch(0.26 0.026 264)); color: var(--foreground); }
  .replies {
    display: flex; flex-direction: column; gap: 10px; margin-left: 10px; padding-left: 14px; padding-top: 2px;
    border-left: 1.5px solid var(--border, oklch(0.29 0.024 264));
  }
  .reply-wrap {
    display: flex; align-items: flex-end; gap: 7px; padding-top: 8px;
    border-top: 1px solid color-mix(in oklch, var(--border, oklch(0.29 0.024 264)) 65%, transparent);
  }
  .reply-box {
    flex: 1; display: flex; align-items: flex-end; gap: 6px;
    background: var(--background, oklch(0.145 0.014 264)); border: 1px solid var(--input, oklch(0.27 0.022 264));
    border-radius: min(var(--radius, 0.625rem), 10px); padding: 5px 6px 5px 9px;
  }
  .reply-box:focus-within {
    border-color: var(--ring, var(--primary, #f472b6));
    box-shadow: 0 0 0 2px color-mix(in oklch, var(--ring, var(--primary, #f472b6)) 18%, transparent);
  }
  .reply-ta {
    flex: 1; border: 0; background: transparent; color: var(--foreground);
    font-family: inherit; font-size: 12.5px; line-height: 1.4; min-height: 22px; max-height: 110px;
    resize: none; outline: none; padding: 2px 0;
  }
  .reply-ta::placeholder, .ta::placeholder, .emoji-input::placeholder { color: var(--muted-foreground, oklch(0.68 0.024 264)); }
  .send-circle {
    all: unset; width: 24px; height: 24px; border-radius: 999px; flex-shrink: 0;
    display: inline-flex; align-items: center; justify-content: center;
    background: var(--primary, oklch(0.69 0.21 355)); color: var(--primary-foreground, #fff); cursor: pointer;
  }
  .send-circle:disabled { background: var(--muted, oklch(0.22 0.018 264)); color: var(--muted-foreground); cursor: default; opacity: 0.65; }
  .edit-wrap { padding-left: 28px; display: flex; flex-direction: column; gap: 6px; }
  .row-end { display: flex; justify-content: flex-end; gap: 6px; }
  .ta {
    width: 100%; min-height: 44px; resize: vertical; border-radius: min(var(--radius, 0.625rem), 8px);
    border: 1px solid var(--input, oklch(0.27 0.022 264)); background: var(--background); color: var(--foreground);
    font-family: inherit; font-size: 12.5px; padding: 7px 9px; outline: none;
  }
  .ta:focus { border-color: var(--ring, var(--primary, #f472b6)); box-shadow: 0 0 0 2px color-mix(in oklch, var(--ring, var(--primary, #f472b6)) 18%, transparent); }
  .mention-menu {
    position: fixed; pointer-events: auto; min-width: 200px; max-width: 280px; background: var(--popover, oklch(0.195 0.02 264));
    color: var(--popover-foreground, var(--foreground)); border: 1px solid var(--border, oklch(0.29 0.024 264));
    border-radius: min(var(--radius, 0.625rem), 10px); box-shadow: 0 12px 28px rgba(0,0,0,0.26);
    padding: 4px; display: none; flex-direction: column; gap: 2px; z-index: 30;
  }
  .mention-menu.open { display: flex; }
  .mention-opt {
    all: unset; display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 6px 8px; border-radius: 6px; cursor: pointer; font-size: 12px;
  }
  .mention-opt:hover, .mention-opt.selected { background: var(--accent, oklch(0.26 0.026 264)); color: var(--accent-foreground, var(--foreground)); }
  .mention-meta { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--muted-foreground); }
  .emoji-pop {
    position: fixed; pointer-events: auto; background: var(--popover, oklch(0.195 0.02 264)); color: var(--popover-foreground, var(--foreground));
    border: 1px solid var(--border, oklch(0.29 0.024 264)); border-radius: min(var(--radius, 0.625rem), 10px);
    box-shadow: 0 12px 30px rgba(0,0,0,0.26); padding: 8px; display: none; flex-direction: column; gap: 6px;
    width: 238px; z-index: 30;
  }
  .emoji-pop.open { display: flex; }
  .emoji-grid { display: flex; flex-wrap: wrap; gap: 3px; }
  .emoji-btn { all: unset; width: 26px; height: 26px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; font-size: 15px; cursor: pointer; }
  .emoji-btn:hover { background: var(--accent, oklch(0.26 0.026 264)); }
  .emoji-input {
    width: 100%; padding: 5px 8px; border-radius: 7px; border: 1px solid var(--input, oklch(0.27 0.022 264));
    background: var(--background); color: var(--foreground); font-family: inherit; font-size: 12px; outline: none;
  }
  .toast {
    position: fixed; bottom: 12px; right: 12px; max-width: 336px; pointer-events: auto;
    padding: 7px 12px; border-radius: 999px;
    background: var(--destructive, oklch(0.64 0.21 18)); color: var(--destructive-foreground, #fff);
    font-size: 12px; font-weight: 500; text-align: center; display: none; z-index: 35;
  }
  .toast.open { display: block; }

  /* Floating composer popover */
  .popover-backdrop {
    position: fixed; inset: 0; pointer-events: auto; background: transparent; z-index: 20;
  }
  .popover-shell {
    position: fixed; pointer-events: auto; z-index: 21;
    width: 328px; height: 192px; max-width: calc(100vw - 24px);
    border-radius: calc(var(--radius, 0.625rem) + 2px);
    overflow: visible;
    border: 1px solid var(--border, oklch(0.29 0.024 264));
    background: var(--popover, oklch(0.195 0.02 264));
    color: var(--popover-foreground, oklch(0.955 0.008 264));
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.28), 0 2px 6px rgba(0, 0, 0, 0.12);
    opacity: 0;
    transform: translateY(4px) scale(0.985);
    transition: opacity 140ms cubic-bezier(0.2, 0, 0, 1), transform 140ms cubic-bezier(0.2, 0, 0, 1);
  }
  .popover-shell.open {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
  .composer {
    height: 100%; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; position: relative;
  }
  .composer-quote {
    display: flex; align-items: center; gap: 6px; font-size: 11.5px;
    color: var(--muted-foreground, oklch(0.68 0.024 264));
    border-left: 2px solid var(--warning, oklch(0.77 0.16 70)); padding: 2px 8px;
    background: color-mix(in oklch, var(--warning, #fbbf24) 9%, transparent);
    border-radius: 0 4px 4px 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 0;
  }
  .composer-quote.point { border-left-color: var(--primary, oklch(0.69 0.21 355)); background: color-mix(in oklch, var(--primary, #f472b6) 10%, transparent); }
  .composer-quote.page { border-left-color: var(--info, oklch(0.68 0.16 250)); background: color-mix(in oklch, var(--info, #38bdf8) 10%, transparent); }
  .composer-ta {
    flex: 1; width: 100%; resize: none; border-radius: min(var(--radius, 0.625rem), 8px);
    border: 1px solid var(--input, oklch(0.27 0.022 264));
    background: var(--background, oklch(0.145 0.014 264));
    color: var(--foreground, oklch(0.955 0.008 264));
    font-family: inherit; font-size: 12.5px; line-height: 1.45; padding: 7px 9px; outline: none;
  }
  .composer-ta:focus { border-color: var(--ring, var(--primary, #f472b6)); box-shadow: 0 0 0 2px color-mix(in oklch, var(--ring, var(--primary, #f472b6)) 18%, transparent); }
  .composer-ta::placeholder { color: var(--muted-foreground, oklch(0.68 0.024 264)); }
  .composer-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-shrink: 0; }
  .composer-hint { font-size: 10.5px; color: var(--muted-foreground, oklch(0.68 0.024 264)); }
  .composer-btns { display: flex; align-items: center; gap: 5px; }
  .composer-mention-menu {
    position: absolute; left: 12px; right: 12px; bottom: 44px; max-height: 112px; overflow-y: auto;
    background: var(--popover, oklch(0.195 0.02 264)); color: var(--popover-foreground, var(--foreground));
    border: 1px solid var(--border, oklch(0.29 0.024 264));
    border-radius: 8px; box-shadow: 0 10px 24px rgba(0,0,0,0.3); padding: 4px; display: none;
    flex-direction: column; gap: 2px; z-index: 10;
  }
  .composer-mention-menu.open { display: flex; }
`;
