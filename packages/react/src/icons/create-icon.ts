import { createElement, type ComponentProps, type FunctionComponent } from "react";

export interface IconProps extends Omit<ComponentProps<"svg">, "children"> {
  /** Width and height. By default a little more than the text it is in. */
  size?: number | string;
}

export type IconComponent = FunctionComponent<IconProps>;

/** The parts of an icon's drawing, as lucide has them. */
export type IconShape = readonly (readonly [tag: string, attributes: Readonly<Record<string, string>>])[];

/**
 * The component of one icon, which is all that its file in the build has besides its shape. It is
 * hidden from screen readers, as most stand beside words, unless it has a name of its own.
 */
export function createIcon(name: string, shape: IconShape): IconComponent {
  const parts = shape.map(([tag, attributes], index) => createElement(tag, { ...attributes, key: index }));
  function Icon({ size = "1.2em", className, ...props }: IconProps) {
    const named = props["aria-label"] !== undefined || props["aria-labelledby"] !== undefined;
    return createElement(
      "svg",
      {
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 2,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        ...(named ? { role: "img" } : { "aria-hidden": true }),
        ...props,
        className: className ? `fl-lucide ${className}` : "fl-lucide",
      },
      parts,
    );
  }
  Icon.displayName = name;
  return Icon;
}
