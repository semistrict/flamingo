import { Panel, type PanelProps } from "./panel.tsx";

/** For another width than 520 pixels: `style={{ width: 720 }}`. */
export type DialogProps = PanelProps;

const LOOK = { component: "Dialog", panel: "fl-dialog", viewport: "fl-dialog-viewport", away: "down" } as const;

/** Something to finish or close before going on. The focus goes to its first control, and back when it closes. */
export function Dialog(props: DialogProps) {
  return <Panel {...props} look={LOOK} />;
}
