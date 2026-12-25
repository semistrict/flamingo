import { Panel, type PanelProps } from "./panel.tsx";

/** For another width than 440 pixels: `style={{ width: 600 }}`. */
export interface SheetProps extends PanelProps {
  side?: "left" | "right";
}

const LOOKS = {
  left: { component: "Sheet", panel: "fl-dialog fl-sheet", viewport: "fl-sheet-viewport fl-sheet-viewport-left", away: "left" },
  right: { component: "Sheet", panel: "fl-dialog fl-sheet", viewport: "fl-sheet-viewport", away: "right" },
} as const;

/** A panel along the side of the page, with room for more than a dialog: a record's details, filters, a menu. On a phone it comes from the bottom. */
export function Sheet({ side = "right", ...props }: SheetProps) {
  return <Panel {...props} look={LOOKS[side]} />;
}
