import { useState, type FormEvent } from "react";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  Row,
  Stack,
  Textarea,
  useAction,
} from "flamingo/react";
import { DatePicker } from "flamingo/calendar";
import { usePollsBinding } from "@/lib/polls";

/** The end of a day on the viewer's clock. */
const endOf = (day: string) => new Date(`${day}T23:59:59`).toISOString();
/** Today on the viewer's clock, such as 2026-08-25. */
const today = () => new Date().toLocaleDateString("sv");

export function NewPoll() {
  const POLLS = usePollsBinding();
  const [question, setQuestion] = useState("");
  const [choices, setChoices] = useState("");
  const [lastDay, setLastDay] = useState<string | null>(null);
  // POLLS itself says what is wrong with a poll, such as too few choices. That is shown beside the button.
  const open = useAction(
    () => POLLS.open(question, choices.split("\n").map((choice) => choice.trim()).filter(Boolean), lastDay ? endOf(lastDay) : undefined),
    { errorToast: false },
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!(await open.run())) return;
    setQuestion("");
    setChoices("");
    setLastDay(null);
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Ask something</CardTitle>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} autoComplete="off">
          <Stack gap="sm">
            <Field>
              <FieldLabel>Question</FieldLabel>
              <Input required maxLength={200} placeholder="Where should we have lunch?" value={question} onChange={(event) => setQuestion(event.target.value)} />
            </Field>
            <Field>
              <FieldLabel>Choices, one per line</FieldLabel>
              <Textarea required rows={3} placeholder={"Tacos\nRamen\nSalad"} value={choices} onChange={(event) => setChoices(event.target.value)} />
            </Field>
            <Field>
              <FieldLabel>Last day to vote</FieldLabel>
              <DatePicker className="max-w-55" value={lastDay} onChange={setLastDay} min={today()} placeholder="No end" />
              <FieldDescription>Without one, it stays open until you close it.</FieldDescription>
            </Field>
            <Row gap="sm">
              <Button disabled={open.pending}>Open poll</Button>
              {open.error && (
                <span className="text-xs text-destructive" role="alert">
                  {open.error.message}
                </span>
              )}
            </Row>
          </Stack>
        </form>
      </CardContent>
    </Card>
  );
}
