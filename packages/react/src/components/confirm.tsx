import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { authorError } from "../author-error.ts";
import { Button } from "./button.tsx";

export interface ConfirmOptions {
  title: ReactNode;
  /** What happens then, and whether it can be undone. */
  description?: ReactNode;
  /** What the button does, such as "Delete". */
  confirmText?: string;
  cancelText?: string;
  /** For what cannot be undone: a red button, and Enter cancels. */
  destructive?: boolean;
}

interface Question extends ConfirmOptions {
  id: number;
  answer(confirmed: boolean): void;
}

let asked = 0;
let ask: ((question: Question) => void) | null = null;

/** Ask before going on: `if (await confirm({ title: "Delete the task?", destructive: true })) …`. */
export function confirm(question: string | ConfirmOptions): Promise<boolean> {
  const show = ask;
  if (!show) throw authorError("confirm() works once mount() shows the app: call it in an event handler.");
  const options = typeof question === "string" ? { title: question } : question;
  return new Promise((answer) => show({ ...options, id: ++asked, answer }));
}

/** Shows what `confirm()` asks, one question after the other. `mount()` renders it. */
export function ConfirmHost() {
  const [questions, setQuestions] = useState<readonly Question[]>([]);
  useEffect(() => {
    ask = (question) => setQuestions((waiting) => [...waiting, question]);
    return () => {
      ask = null;
    };
  }, []);

  const question = questions[0];
  if (!question) return null;
  const answer = (confirmed: boolean) => {
    question.answer(confirmed);
    setQuestions((waiting) => waiting.filter((other) => other !== question));
  };
  return <ConfirmDialog key={question.id} {...question} answer={answer} />;
}

function ConfirmDialog({ title, description, confirmText = "Continue", cancelText = "Cancel", destructive, answer }: Question) {
  const cancel = useRef<HTMLButtonElement>(null);
  const go = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog.Root open onOpenChange={(open) => open || answer(false)}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fl-backdrop" />
        <AlertDialog.Viewport className="fl-dialog-viewport">
          <AlertDialog.Popup className="fl-dialog fl-confirm" initialFocus={destructive ? cancel : go}>
            <div className="fl-dialog-header">
              <AlertDialog.Title className="fl-dialog-title">{title}</AlertDialog.Title>
              {description != null ? <AlertDialog.Description className="fl-dialog-description">{description}</AlertDialog.Description> : null}
            </div>
            <div className="fl-dialog-footer">
              <Button ref={cancel} variant="outline" onClick={() => answer(false)}>
                {cancelText}
              </Button>
              <Button ref={go} variant={destructive ? "destructive" : "default"} onClick={() => answer(true)}>
                {confirmText}
              </Button>
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Viewport>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
