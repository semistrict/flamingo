/** What every `flamingo/icons/<name>` declares: one icon, as its default export. */
import type { IconComponent } from "./create-icon.ts";

export type { IconComponent, IconProps } from "./create-icon.ts";

declare const Icon: IconComponent;
export default Icon;
