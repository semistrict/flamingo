import { slugifyMentionHandle } from "@flamingo/protocol";
import { useCallback, useId, useMemo, useRef, useState } from "react";
import type * as React from "react";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "../../lib/utils.ts";

export interface MentionCandidate {
  userId: string;
  handle: string;
  displayName: string | null;
  email: string | null;
}

export interface ActiveMentionRange {
  start: number;
  end: number;
  query: string;
}

const VALID_HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ACTIVE_MENTION_RE = /(?:^|[\s(])@([a-zA-Z0-9_.-]{0,48})$/;
const FOLLOWING_HANDLE_CHAR_RE = /[a-zA-Z0-9_-]/;
const NAV_KEYS = new Set(["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"]);

function toValidMentionHandle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^@+/, "");
  if (!/[a-zA-Z0-9]/.test(cleaned)) return null;
  const slug = slugifyMentionHandle(cleaned);
  return VALID_HANDLE_RE.test(slug) ? slug : null;
}

/** Derive a lowercase `@handle` matching server-side `extractCommentMentions` & `matchesProfileHandle`. */
export function deriveMentionHandle(member: {
  displayName?: string | null;
  email?: string | null;
  userId: string;
}): string | null {
  if (member.email) {
    const email = member.email.trim();
    const atIdx = email.indexOf("@");
    const localPart = atIdx === 0 ? "" : atIdx > 0 ? email.slice(0, atIdx) : email;
    const emailHandle = toValidMentionHandle(localPart);
    if (emailHandle) return emailHandle;
  }
  return toValidMentionHandle(member.displayName) ?? toValidMentionHandle(member.userId);
}

/**
 * Build mention candidates deduplicated by `userId`.
 * When multiple distinct users share the same derived handle, try each user's
 * displayName slug (if distinct and unused), falling back to the lowercase `userId` handle.
 */
export function buildMentionCandidates(
  members: readonly {
    userId: string;
    displayName?: string | null;
    email?: string | null;
  }[],
): MentionCandidate[] {
  const seen = new Set<string>();
  const entries: Array<{
    userId: string;
    displayName: string | null;
    email: string | null;
    preferred: string;
    secondary: string | null;
  }> = [];

  for (const member of members) {
    if (!member.userId || seen.has(member.userId)) continue;
    const displayName = member.displayName ?? null;
    const email = member.email ?? null;
    const preferred = deriveMentionHandle({ userId: member.userId, displayName, email });
    if (!preferred) continue;
    seen.add(member.userId);
    entries.push({
      userId: member.userId,
      displayName,
      email,
      preferred,
      secondary: toValidMentionHandle(displayName),
    });
  }

  const preferredCounts = new Map<string, number>();
  for (const entry of entries) {
    preferredCounts.set(entry.preferred, (preferredCounts.get(entry.preferred) ?? 0) + 1);
  }

  const secondaryCounts = new Map<string, number>();
  for (const entry of entries) {
    if ((preferredCounts.get(entry.preferred) ?? 0) <= 1) continue;
    if (!entry.secondary || preferredCounts.has(entry.secondary)) continue;
    secondaryCounts.set(entry.secondary, (secondaryCounts.get(entry.secondary) ?? 0) + 1);
  }

  return entries.map((entry) => {
    const isColliding = (preferredCounts.get(entry.preferred) ?? 0) > 1;
    let handle = entry.preferred;
    if (isColliding) {
      if (
        entry.secondary &&
        !preferredCounts.has(entry.secondary) &&
        secondaryCounts.get(entry.secondary) === 1
      ) {
        handle = entry.secondary;
      } else {
        handle = toValidMentionHandle(entry.userId) ?? entry.userId.toLowerCase();
      }
    }
    return {
      userId: entry.userId,
      handle,
      displayName: entry.displayName,
      email: entry.email,
    };
  });
}

/** Detect an active `@query` token before `cursor` (not inside emails or mid-word). */
export function detectActiveMention(value: string, cursor: number): ActiveMentionRange | null {
  if (cursor <= 0 || cursor > value.length) return null;
  if (cursor < value.length && FOLLOWING_HANDLE_CHAR_RE.test(value[cursor]!)) return null;
  const match = ACTIVE_MENTION_RE.exec(value.slice(0, cursor));
  if (!match) return null;
  const query = match[1] ?? "";
  return { start: cursor - query.length - 1, end: cursor, query };
}

/** Filter and rank candidates case-insensitively across handle, displayName, and email, deduped by userId. */
export function filterMentionCandidates(
  candidates: readonly MentionCandidate[],
  query: string,
  limit = 6,
): MentionCandidate[] {
  if (limit <= 0) return [];
  const seen = new Set<string>();
  const deduped: MentionCandidate[] = [];
  for (const c of candidates) {
    if (!c.userId || !c.handle || seen.has(c.userId)) continue;
    seen.add(c.userId);
    deduped.push(c);
  }
  const needle = query.trim().toLowerCase();
  if (!needle) return deduped.slice(0, limit);

  const ranked: Array<{ candidate: MentionCandidate; rank: number; order: number }> = [];
  for (let i = 0; i < deduped.length; i++) {
    const c = deduped[i]!;
    const handle = c.handle.toLowerCase();
    const name = (c.displayName ?? "").toLowerCase();
    const email = (c.email ?? "").toLowerCase();
    const rank = handle.startsWith(needle)
      ? 0
      : name.startsWith(needle) || email.startsWith(needle)
        ? 1
        : handle.includes(needle) || name.includes(needle) || email.includes(needle)
          ? 2
          : -1;
    if (rank >= 0) ranked.push({ candidate: c, rank, order: i });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return ranked.slice(0, limit).map((r) => r.candidate);
}

/** Replace the active `@query` range with `@handle ` and return the updated caret offset. */
export function applyMentionInsertion(
  value: string,
  range: { start: number; end: number },
  handle: string,
): { nextValue: string; nextCursor: number } {
  const before = value.slice(0, range.start);
  const after = value.slice(range.end);
  const cleanHandle = handle.replace(/^@+/, "");
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = needsSpace ? `@${cleanHandle} ` : `@${cleanHandle}`;
  return {
    nextValue: `${before}${inserted}${after}`,
    nextCursor: range.start + inserted.length + (needsSpace ? 0 : 1),
  };
}

export interface MentionTextareaProps
  extends Omit<React.ComponentProps<"textarea">, "value" | "onChange"> {
  value: string;
  onValueChange: (value: string) => void;
  candidates: readonly MentionCandidate[];
  popoverPlacement?: "top" | "bottom";
}

export function MentionTextarea({
  ref, value, onValueChange, candidates, popoverPlacement = "bottom",
  disabled, onKeyDown, onClick, onSelect, onKeyUp, onBlur, className, ...props
}: MentionTextareaProps) {
  const listboxId = useId();
  const innerRef = useRef<HTMLTextAreaElement | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [dismissedStart, setDismissedStart] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const setRefs = useCallback(
    (node: HTMLTextAreaElement | null) => {
      innerRef.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );

  const syncMentionFromElement = useCallback(
    (el: HTMLTextAreaElement) => {
      const nextPos = el.selectionStart ?? el.value.length;
      setCursor(nextPos);
      const nextMention = detectActiveMention(el.value, nextPos);
      if (!nextMention || nextMention.start !== dismissedStart) setDismissedStart(null);
    },
    [dismissedStart],
  );

  const activeMention = useMemo(
    () => (!disabled && cursor !== null ? detectActiveMention(value, cursor) : null),
    [disabled, cursor, value],
  );
  const filtered = useMemo(
    () => (activeMention ? filterMentionCandidates(candidates, activeMention.query) : []),
    [activeMention, candidates],
  );
  const isOpen =
    activeMention !== null && activeMention.start !== dismissedStart && filtered.length > 0;
  const safeIndex = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;

  const selectCandidate = useCallback(
    (candidate: MentionCandidate) => {
      if (!activeMention) return;
      const { nextValue, nextCursor } = applyMentionInsertion(value, activeMention, candidate.handle);
      onValueChange(nextValue);
      setCursor(nextCursor);
      setDismissedStart(null);
      setActiveIndex(0);
      requestAnimationFrame(() => {
        innerRef.current?.focus();
        innerRef.current?.setSelectionRange(nextCursor, nextCursor);
      });
    },
    [activeMention, value, onValueChange],
  );

  return (
    <div className="relative">
      <Textarea
        ref={setRefs}
        value={value}
        disabled={disabled}
        className={className}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-activedescendant={isOpen ? `${listboxId}-opt-${safeIndex}` : undefined}
        onChange={(e) => {
          setActiveIndex(0);
          syncMentionFromElement(e.target);
          onValueChange(e.target.value);
        }}
        onClick={(e) => {
          syncMentionFromElement(e.currentTarget);
          onClick?.(e);
        }}
        onSelect={(e) => {
          syncMentionFromElement(e.currentTarget);
          onSelect?.(e);
        }}
        onKeyUp={(e) => {
          if (!isOpen || !NAV_KEYS.has(e.key)) {
            syncMentionFromElement(e.currentTarget);
          }
          onKeyUp?.(e);
        }}
        onBlur={(e) => { setCursor(null); setDismissedStart(null); onBlur?.(e); }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (isOpen && !((e.metaKey || e.ctrlKey) && e.key === "Enter")) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const delta = e.key === "ArrowDown" ? 1 : -1;
              setActiveIndex((prev) => (prev + delta + filtered.length) % filtered.length);
              return;
            }
            if (e.key === "Enter" || e.key === "Tab") {
              e.preventDefault();
              if (filtered[safeIndex]) selectCandidate(filtered[safeIndex]!);
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setDismissedStart(activeMention.start);
              return;
            }
          }
          onKeyDown?.(e);
        }}
        {...props}
      />
      {isOpen && (
        <div
          id={listboxId}
          role="listbox"
          aria-label="Mention teammate"
          className={cn(
            "absolute left-0 z-50 w-full max-w-sm overflow-hidden rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md",
            popoverPlacement === "top" ? "bottom-full mb-1" : "top-full mt-1",
          )}
        >
          {filtered.map((candidate, index) => {
            const isActive = index === safeIndex;
            const primary = candidate.displayName || candidate.email || candidate.handle;
            const secondary = candidate.displayName && candidate.email ? candidate.email : null;
            return (
              <button
                key={candidate.userId}
                id={`${listboxId}-opt-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={isActive}
                onMouseDown={(e) => { e.preventDefault(); selectCandidate(candidate); }}
                onMouseEnter={() => setActiveIndex(index)}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                  isActive ? "bg-accent text-accent-foreground" : "text-popover-foreground hover:bg-accent/60",
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium">{primary}</span>
                  {secondary && <span className="hidden truncate text-[11px] text-muted-foreground sm:inline">{secondary}</span>}
                </span>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">@{candidate.handle}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
