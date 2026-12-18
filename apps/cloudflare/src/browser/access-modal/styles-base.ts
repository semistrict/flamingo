const LIGHT_TOKENS = `
  color-scheme: light;
  --fam-backdrop: rgba(15, 23, 42, 0.48);
  --fam-bg: #ffffff;
  --fam-surface: #f5f6fa;
  --fam-surface-hover: #eceef6;
  --fam-fg: #141726;
  --fam-muted: #5b6178;
  --fam-border: rgba(15, 23, 42, 0.12);
  --fam-border-strong: rgba(15, 23, 42, 0.22);
  --fam-primary: var(--primary, #d6336c);
  --fam-primary-hover: color-mix(in oklch, var(--fam-primary) 90%, #000000);
  --fam-primary-fg: #ffffff;
  --fam-accent-bg: color-mix(in oklch, var(--fam-primary) 10%, transparent);
  --fam-accent-border: color-mix(in oklch, var(--fam-primary) 28%, transparent);
  --fam-info-bg: rgba(2, 132, 199, 0.08);
  --fam-info-border: rgba(2, 132, 199, 0.24);
  --fam-info-fg: #0369a1;
  --fam-success-bg: rgba(5, 150, 105, 0.09);
  --fam-success-border: rgba(5, 150, 105, 0.28);
  --fam-success-fg: #047857;
  --fam-danger-bg: rgba(220, 38, 38, 0.08);
  --fam-danger-border: rgba(220, 38, 38, 0.28);
  --fam-danger-fg: #b91c1c;
  --fam-input-bg: #ffffff;
  --fam-shadow: 0 24px 64px rgba(15, 23, 42, 0.22), 0 0 0 1px rgba(15, 23, 42, 0.08);
`;

export const MODAL_BASE_STYLES = `
:host {
  all: initial;
  color-scheme: dark;
  --fam-backdrop: rgba(7, 8, 15, 0.72);
  --fam-bg: #141624;
  --fam-surface: #1b1e30;
  --fam-surface-hover: #23273d;
  --fam-fg: #f4f4f8;
  --fam-muted: #9a9fb8;
  --fam-border: rgba(255, 255, 255, 0.12);
  --fam-border-strong: rgba(255, 255, 255, 0.22);
  --fam-primary: var(--primary, #e5487f);
  --fam-primary-hover: color-mix(in oklch, var(--fam-primary) 88%, #ffffff);
  --fam-primary-fg: #ffffff;
  --fam-accent-bg: color-mix(in oklch, var(--fam-primary) 14%, transparent);
  --fam-accent-border: color-mix(in oklch, var(--fam-primary) 34%, transparent);
  --fam-info-bg: rgba(56, 189, 248, 0.1);
  --fam-info-border: rgba(56, 189, 248, 0.28);
  --fam-info-fg: #bae6fd;
  --fam-success-bg: rgba(52, 211, 153, 0.12);
  --fam-success-border: rgba(52, 211, 153, 0.32);
  --fam-success-fg: #6ee7b7;
  --fam-danger-bg: rgba(248, 113, 113, 0.12);
  --fam-danger-border: rgba(248, 113, 113, 0.34);
  --fam-danger-fg: #fca5a5;
  --fam-input-bg: #0f111d;
  --fam-shadow: 0 24px 64px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.06);
  --fam-radius: min(var(--radius, 14px), 16px);
  --fam-font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif);
  --fam-mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  position: fixed;
  inset: 0;
  z-index: 2147483002;
  font-family: var(--fam-font);
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--fam-fg);
}

@media (prefers-color-scheme: light) {
  :host(:not([data-flamingo-appearance="dark"])) { ${LIGHT_TOKENS} }
}

:host([data-flamingo-appearance="light"]) { ${LIGHT_TOKENS} }

*, *::before, *::after { box-sizing: border-box; }

.backdrop {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: var(--fam-backdrop);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  animation: fam-fade 140ms ease-out;
}

.dialog {
  width: 100%;
  max-width: 492px;
  max-height: min(680px, calc(100dvh - 32px));
  display: flex;
  flex-direction: column;
  background: var(--fam-bg);
  color: var(--fam-fg);
  border: 1px solid var(--fam-border);
  border-radius: var(--fam-radius);
  box-shadow: var(--fam-shadow);
  overflow: hidden;
  outline: none;
  animation: fam-pop 160ms cubic-bezier(0.16, 1, 0.3, 1);
}

@keyframes fam-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes fam-pop {
  from { opacity: 0; transform: translateY(8px) scale(0.985); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

.header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 18px 14px;
  border-bottom: 1px solid var(--fam-border);
}

.header-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.badge-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--fam-primary);
}

.shield-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}

.title {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
  line-height: 1.3;
  letter-spacing: -0.015em;
  color: var(--fam-fg);
  overflow-wrap: anywhere;
}

.subtitle {
  margin: 0;
  font-size: 12.5px;
  color: var(--fam-muted);
  overflow-wrap: anywhere;
}

.close-btn {
  all: unset;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  color: var(--fam-muted);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 120ms ease, color 120ms ease;
}

.close-btn:hover {
  background: var(--fam-surface-hover);
  color: var(--fam-fg);
}

.body {
  padding: 16px 18px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
}

.note-box {
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--fam-surface);
  border: 1px solid var(--fam-border);
  border-left: 3px solid var(--fam-border-strong);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.note-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--fam-muted);
}

.note-text {
  margin: 0;
  font-size: 13px;
  color: var(--fam-fg);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.copy {
  margin: 0;
  font-size: 13.5px;
  color: var(--fam-fg);
}

.muted {
  color: var(--fam-muted);
  font-size: 12.5px;
}

.card {
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--fam-surface);
  border: 1px solid var(--fam-border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.meta-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.meta-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--fam-muted);
}

.pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--fam-bg);
  border: 1px solid var(--fam-border);
  font-family: var(--fam-mono);
  font-size: 11.5px;
  color: var(--fam-fg);
  max-width: 100%;
  overflow-wrap: anywhere;
}

.callout {
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 12.5px;
  line-height: 1.45;
  border: 1px solid var(--fam-info-border);
  background: var(--fam-info-bg);
  color: var(--fam-info-fg);
}

.callout.success {
  border-color: var(--fam-success-border);
  background: var(--fam-success-bg);
  color: var(--fam-success-fg);
}

.callout.danger {
  border-color: var(--fam-danger-border);
  background: var(--fam-danger-bg);
  color: var(--fam-danger-fg);
}
`;
