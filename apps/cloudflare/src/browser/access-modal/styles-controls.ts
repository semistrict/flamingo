export const MODAL_CONTROLS_STYLES = `
.checkbox-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--fam-surface);
  border: 1px solid var(--fam-border);
  cursor: pointer;
  user-select: none;
}

.checkbox-row input[type="checkbox"] {
  margin-top: 2px;
  width: 15px;
  height: 15px;
  accent-color: var(--fam-primary);
  cursor: pointer;
  flex-shrink: 0;
}

.checkbox-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.checkbox-title {
  font-size: 13px;
  font-weight: 550;
  color: var(--fam-fg);
}

.checkbox-desc {
  font-size: 12px;
  color: var(--fam-muted);
}

.search-input,
.text-input {
  width: 100%;
  padding: 8px 11px;
  border-radius: 9px;
  border: 1px solid var(--fam-border-strong);
  background: var(--fam-input-bg);
  color: var(--fam-fg);
  font-family: var(--fam-font);
  font-size: 13px;
  line-height: 1.4;
  outline: none;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}

.search-input::placeholder,
.text-input::placeholder {
  color: var(--fam-muted);
}

.search-input:focus,
.text-input:focus {
  border-color: var(--fam-primary);
  box-shadow: 0 0 0 2px var(--fam-accent-bg);
}

.resource-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 248px;
  overflow-y: auto;
  padding: 2px;
}

.resource-item {
  all: unset;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--fam-border);
  background: var(--fam-surface);
  cursor: pointer;
  transition: background 110ms ease, border-color 110ms ease;
  text-align: left;
}

.resource-item:hover {
  background: var(--fam-surface-hover);
  border-color: var(--fam-border-strong);
}

.resource-item[aria-checked="true"] {
  background: var(--fam-accent-bg);
  border-color: var(--fam-accent-border);
}

.resource-item.readonly {
  cursor: default;
}

.resource-item.readonly:hover {
  background: var(--fam-surface);
  border-color: var(--fam-border);
}

.indicator {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border: 1.5px solid var(--fam-border-strong);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--fam-bg);
  transition: border-color 110ms ease, background 110ms ease;
}

.indicator.radio { border-radius: 999px; }
.indicator.checkbox { border-radius: 4px; }

.resource-item[aria-checked="true"] .indicator {
  border-color: var(--fam-primary);
  background: var(--fam-primary);
}

.indicator-mark {
  display: none;
}

.resource-item[aria-checked="true"] .indicator-mark {
  display: block;
}

.indicator.radio .indicator-mark {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #ffffff;
}

.indicator.checkbox .indicator-mark {
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}

.resource-meta {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.resource-label {
  font-size: 13px;
  font-weight: 550;
  color: var(--fam-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.resource-sub {
  font-size: 11.5px;
  color: var(--fam-muted);
  font-family: var(--fam-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag {
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--fam-bg);
  border: 1px solid var(--fam-border);
  color: var(--fam-muted);
  white-space: nowrap;
}

.manual-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border-radius: 10px;
  background: var(--fam-surface);
  border: 1px solid var(--fam-border);
}

.manual-row {
  display: flex;
  gap: 8px;
}

.manual-row .text-input {
  flex: 1;
  min-width: 0;
}

.empty-state {
  padding: 18px 12px;
  text-align: center;
  color: var(--fam-muted);
  font-size: 12.5px;
  border-radius: 10px;
  border: 1px dashed var(--fam-border-strong);
}

.loading-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 2px;
  color: var(--fam-muted);
  font-size: 13px;
}

.spinner {
  width: 16px;
  height: 16px;
  border-radius: 999px;
  border: 2px solid var(--fam-border-strong);
  border-top-color: var(--fam-primary);
  animation: fam-spin 680ms linear infinite;
  flex-shrink: 0;
}

@keyframes fam-spin {
  to { transform: rotate(360deg); }
}

.footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 18px 14px;
  border-top: 1px solid var(--fam-border);
  background: color-mix(in oklch, var(--fam-surface) 45%, var(--fam-bg));
}

.footer-left {
  font-size: 12px;
  color: var(--fam-muted);
  min-width: 0;
}

.footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
  margin-left: auto;
}

.btn {
  all: unset;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: 9px;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn-primary {
  background: var(--fam-primary);
  color: var(--fam-primary-fg);
}

.btn-primary:hover:not(:disabled) {
  background: var(--fam-primary-hover);
}

.btn-secondary {
  background: var(--fam-surface);
  color: var(--fam-fg);
  border: 1px solid var(--fam-border-strong);
}

.btn-secondary:hover:not(:disabled) {
  background: var(--fam-surface-hover);
}

.btn-ghost {
  color: var(--fam-muted);
  padding: 7px 10px;
}

.btn-ghost:hover:not(:disabled) {
  background: var(--fam-surface-hover);
  color: var(--fam-fg);
}

.close-btn:focus-visible,
.btn:focus-visible,
.resource-item:focus-visible {
  outline: 2px solid var(--fam-primary);
  outline-offset: 2px;
}

.type-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

@media (max-width: 480px) {
  .backdrop { padding: 10px; }
  .header, .body, .footer { padding-left: 14px; padding-right: 14px; }
}
`;
