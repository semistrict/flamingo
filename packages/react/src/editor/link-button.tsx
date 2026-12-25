import { Popover } from "@base-ui/react/popover";
import type { Editor } from "@tiptap/react";
import { Link } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "../components/button.tsx";
import { Field, FieldError, FieldLabel } from "../components/field.tsx";
import { Input } from "../components/input.tsx";
import { Row } from "../components/row.tsx";
import { safeLink } from "../rich/safe-address.ts";
import { ToolbarButton } from "./toolbar.tsx";
import { useEditorValue } from "./use-editor-value.ts";

/** Makes a link of the chosen text, or changes the one at the cursor. */
export function LinkButton({ editor, disabled }: { editor: Editor; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [address, setAddress] = useState("");
  const [wrong, setWrong] = useState(false);
  const { on, possible } = useEditorValue(editor, (editor) => ({ on: editor.isActive("link"), possible: !editor.isActive("codeBlock") }));

  const show = (next: boolean) => {
    setOpen(next);
    setWrong(false);
    if (next) setAddress(editor.getAttributes("link").href ?? "");
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    // The page may have the editor in a form of its own, which is not sent by this.
    event.stopPropagation();
    const href = safeLink(completed(address.trim()));
    if (!href) return setWrong(true);
    const chain = editor.chain().extendMarkRange("link");
    if (editor.state.selection.empty && !on) chain.insertContent({ type: "text", text: address.trim(), marks: [{ type: "link", attrs: { href } }] }).run();
    else chain.setLink({ href }).run();
    show(false);
  };
  const remove = () => {
    editor.chain().extendMarkRange("link").unsetLink().run();
    show(false);
  };

  return (
    <Popover.Root open={open} onOpenChange={show}>
      <Popover.Trigger
        disabled={disabled || !possible}
        render={
          <ToolbarButton label="Link" aria-pressed={on} disabled={disabled || !possible}>
            <Link size={16} />
          </ToolbarButton>
        }
      />
      <Popover.Portal>
        <Popover.Positioner className="fl-positioner" align="start" sideOffset={6} collisionPadding={8}>
          <Popover.Popup className="fl-popup fl-popover" aria-label="Link" finalFocus={() => editor.view.dom}>
            <form onSubmit={save} className="fl-stack">
              <Field>
                <FieldLabel>Address</FieldLabel>
                <Input value={address} onChange={(event) => setAddress(event.target.value)} placeholder="https://" inputMode="url" autoComplete="off" />
                <FieldError>{wrong && "Links go to web pages and mail addresses"}</FieldError>
              </Field>
              <Row between>
                {on ? <Button type="button" variant="outline" onClick={remove}>Remove</Button> : <span />}
                <Button type="submit" disabled={!address.trim()}>
                  Save
                </Button>
              </Row>
            </form>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** `example.com` and `ada@example.com` as people write them. */
function completed(address: string): string {
  if (/^(?:[a-z][a-z\d+.-]*:|[/#?.])/i.test(address)) return address;
  return /^[^\s/@]+@[^\s/@]+$/.test(address) ? `mailto:${address}` : `https://${address}`;
}
