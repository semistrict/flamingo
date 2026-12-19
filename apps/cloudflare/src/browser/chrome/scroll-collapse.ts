/** Minimum scroll offset before downward scroll can collapse the top bar. */
export const SCROLL_COLLAPSE_MIN_TOP = 56;
/** Cumulative downward scroll distance required to collapse the top bar. */
export const SCROLL_COLLAPSE_DOWN_DELTA = 24;
/** Scroll offset at or below which the top bar always expands immediately. */
export const SCROLL_EXPAND_TOP = 16;
/** Cumulative upward scroll distance required to expand a collapsed top bar. */
export const SCROLL_EXPAND_UP_DELTA = 14;

export interface ScrollCollapseOptions {
  collapseMinTop?: number;
  collapseDownDelta?: number;
  expandTop?: number;
  expandUpDelta?: number;
}

export interface ScrollCollapseController {
  /** Feed the latest scrollTop (and optional scroll container identity) and return whether the bar should be collapsed. */
  update(scrollTop: number, target?: unknown): boolean;
  /** Re-sync the baseline scroll position without changing the collapsed state (e.g. during viewport resize). */
  sync(scrollTop: number, target?: unknown): boolean;
  /** Mark the bar expanded externally (e.g. hover reveal or pin-open) while preserving the current scroll baseline. */
  expand(): boolean;
  /** Reset to expanded top-of-page state (e.g. on route change or pageshow). */
  reset(): boolean;
  /** Current collapsed state. */
  isCollapsed(): boolean;
}

/**
 * Pure hysteresis state machine for scroll-to-collapse / scroll-up-to-reveal.
 * Guards against micro-scroll jitter, negative overscroll bounce, and multi-container target switches.
 */
export function createScrollCollapseController(options: ScrollCollapseOptions = {}): ScrollCollapseController {
  const collapseMinTop = options.collapseMinTop ?? SCROLL_COLLAPSE_MIN_TOP;
  const collapseDownDelta = options.collapseDownDelta ?? SCROLL_COLLAPSE_DOWN_DELTA;
  const expandTop = options.expandTop ?? SCROLL_EXPAND_TOP;
  const expandUpDelta = options.expandUpDelta ?? SCROLL_EXPAND_UP_DELTA;

  let collapsed = false;
  let lastScrollTop = 0;
  let lastTarget: unknown = undefined;
  let hasTarget = false;
  let downAccum = 0;
  let upAccum = 0;

  return {
    update(rawScrollTop: number, target?: unknown): boolean {
      if (!Number.isFinite(rawScrollTop)) return collapsed;

      // Negative or zero overscroll at top of page always expands and zeroes accumulators.
      if (rawScrollTop <= 0) {
        collapsed = false;
        lastScrollTop = 0;
        lastTarget = target;
        hasTarget = true;
        downAccum = 0;
        upAccum = 0;
        return collapsed;
      }

      // Switching between distinct scroll containers resets the baseline instead of computing a bogus cross-element delta.
      if (hasTarget && target !== lastTarget) {
        lastTarget = target;
        lastScrollTop = rawScrollTop;
        downAccum = 0;
        upAccum = 0;
        if (rawScrollTop <= expandTop) collapsed = false;
        return collapsed;
      }

      const delta = rawScrollTop - lastScrollTop;
      lastScrollTop = rawScrollTop;
      lastTarget = target;
      hasTarget = true;

      if (rawScrollTop <= expandTop) {
        collapsed = false;
        downAccum = 0;
        upAccum = 0;
        return collapsed;
      }

      if (delta > 0) {
        downAccum += delta;
        upAccum = 0;
        if (!collapsed && rawScrollTop >= collapseMinTop && downAccum >= collapseDownDelta) {
          collapsed = true;
          downAccum = 0;
        }
      } else if (delta < 0) {
        upAccum += -delta;
        downAccum = 0;
        if (collapsed && upAccum >= expandUpDelta) {
          collapsed = false;
          upAccum = 0;
        }
      }

      return collapsed;
    },

    sync(rawScrollTop: number, target?: unknown): boolean {
      if (!Number.isFinite(rawScrollTop)) return collapsed;
      lastScrollTop = Math.max(0, rawScrollTop);
      lastTarget = target;
      hasTarget = true;
      downAccum = 0;
      upAccum = 0;
      if (rawScrollTop <= 0) collapsed = false;
      return collapsed;
    },

    expand(): boolean {
      collapsed = false;
      downAccum = 0;
      upAccum = 0;
      return collapsed;
    },

    reset(): boolean {
      collapsed = false;
      lastScrollTop = 0;
      lastTarget = undefined;
      hasTarget = false;
      downAccum = 0;
      upAccum = 0;
      return collapsed;
    },

    isCollapsed(): boolean {
      return collapsed;
    },
  };
}
