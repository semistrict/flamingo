import { Toolbar as Base } from "@base-ui/react/toolbar";
import type { ChainedCommands, Editor } from "@tiptap/react";
import { Bold, Code, Heading1, Heading2, Heading3, Italic, List, ListOrdered, ListTodo, Quote, Redo2, SquareCode, Strikethrough, Undo2, type LucideIcon } from "lucide-react";
import { Fragment, type ComponentProps, type ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { Kbd } from "../components/kbd.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/tooltip.tsx";
import { LinkButton } from "./link-button.tsx";
import { useEditorValue } from "./use-editor-value.ts";

interface Format {
  label: string;
  icon: LucideIcon;
  keys?: string;
  /** What the text at the cursor is, when this is on: a node or mark, and its attributes. */
  is?: readonly [name: string, attributes?: Record<string, unknown>];
  run(chain: ChainedCommands): ChainedCommands;
}

const heading = (level: 1 | 2 | 3, icon: LucideIcon): Format => ({
  label: `Heading ${level}`,
  icon,
  keys: `mod+alt+${level}`,
  is: ["heading", { level }],
  run: (chain) => chain.toggleHeading({ level }),
});

const GROUPS: readonly (readonly Format[])[] = [
  [
    { label: "Bold", icon: Bold, keys: "mod+b", is: ["bold"], run: (chain) => chain.toggleBold() },
    { label: "Italic", icon: Italic, keys: "mod+i", is: ["italic"], run: (chain) => chain.toggleItalic() },
    { label: "Strikethrough", icon: Strikethrough, keys: "mod+shift+s", is: ["strike"], run: (chain) => chain.toggleStrike() },
    { label: "Code", icon: Code, keys: "mod+e", is: ["code"], run: (chain) => chain.toggleCode() },
  ],
  [heading(1, Heading1), heading(2, Heading2), heading(3, Heading3)],
  [
    { label: "Bulleted list", icon: List, keys: "mod+shift+8", is: ["bulletList"], run: (chain) => chain.toggleBulletList() },
    { label: "Numbered list", icon: ListOrdered, keys: "mod+shift+7", is: ["orderedList"], run: (chain) => chain.toggleOrderedList() },
    { label: "Task list", icon: ListTodo, keys: "mod+shift+9", is: ["taskList"], run: (chain) => chain.toggleTaskList() },
  ],
  [
    { label: "Quote", icon: Quote, keys: "mod+shift+b", is: ["blockquote"], run: (chain) => chain.toggleBlockquote() },
    { label: "Code block", icon: SquareCode, keys: "mod+alt+c", is: ["codeBlock"], run: (chain) => chain.toggleCodeBlock() },
  ],
  // A phone has no keys for these.
  [
    { label: "Undo", icon: Undo2, keys: "mod+z", run: (chain) => chain.undo() },
    { label: "Redo", icon: Redo2, keys: "mod+shift+z", run: (chain) => chain.redo() },
  ],
];
const FORMATS = GROUPS.flat();

/** What can be done with the text at the cursor. One stop for the Tab key: the arrow keys go through it. */
export function Toolbar({ children }: { children: ReactNode }) {
  return (
    <Base.Root className="fl-editor-toolbar" aria-label="Formatting">
      {children}
    </Base.Root>
  );
}

export function FormatButtons({ editor, disabled }: { editor: Editor; disabled: boolean }) {
  const states = useEditorValue(editor, (editor) =>
    FORMATS.map(({ is, run }) => ({ on: is && editor.isActive(...is), possible: run(editor.can().chain()).run() })),
  );
  return GROUPS.map((formats, index) => (
    <Fragment key={index}>
      {formats.map((format) => {
        const { on, possible } = states[FORMATS.indexOf(format)]!;
        return (
          <ToolbarButton key={format.label} label={format.label} keys={format.keys} aria-pressed={on} disabled={disabled || !possible} onClick={() => format.run(editor.chain().focus()).run()}>
            <format.icon size={16} />
          </ToolbarButton>
        );
      })}
      {index === 3 ? <LinkButton editor={editor} disabled={disabled} /> : null}
      <Base.Separator className="fl-editor-separator" />
    </Fragment>
  ));
}

const MAC_KEYS: Readonly<Record<string, string>> = { mod: "⌘", shift: "⇧", alt: "⌥" };
const OTHER_KEYS: Readonly<Record<string, string>> = { mod: "Ctrl", shift: "Shift", alt: "Alt" };

/** `mod+shift+b` as it is on the keyboard: ⇧⌘B or Ctrl+Shift+B. */
function written(keys: string): string {
  const isMac = /mac|iphone|ipad/i.test(navigator.platform);
  const names = keys.split("+").map((key) => (isMac ? MAC_KEYS : OTHER_KEYS)[key] ?? key.toUpperCase());
  return names.join(isMac ? "" : "+");
}

export interface ToolbarButtonProps extends ComponentProps<"button"> {
  label: string;
  keys?: string;
}

export function ToolbarButton({ label, keys, className, ...props }: ToolbarButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Base.Button {...props} aria-label={label} className={classNames("fl-editor-button", className)} />} />
      <TooltipContent>
        {label} {keys ? <Kbd>{written(keys)}</Kbd> : null}
      </TooltipContent>
    </Tooltip>
  );
}
