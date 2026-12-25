import { useState } from "react";
import { Button, Card, Field, Input, Row, Stack, Textarea, useAction, useEnv } from "flamingo/react";

export function NewPoll() {
  const { POLLS } = useEnv();
  const [question, setQuestion] = useState("");
  const [choices, setChoices] = useState("");
  // POLLS itself says what is wrong with a poll, such as too few choices. That is shown beside the button.
  const open = useAction(() => POLLS.open(question, choices.split("\n").map((choice) => choice.trim()).filter(Boolean)), { errorToast: false });

  const submit = async (event) => {
    event.preventDefault();
    if (!(await open.run())) return;
    setQuestion("");
    setChoices("");
  };
  return (
    <Card title="Ask something">
      <form onSubmit={submit} autoComplete="off">
        <Stack gap="sm">
          <Field label="Question">
            <Input required maxLength={200} placeholder="Where should we have lunch?" value={question} onChange={(event) => setQuestion(event.target.value)} />
          </Field>
          <Field label="Choices, one per line">
            <Textarea required rows={3} placeholder={"Tacos\nRamen\nSalad"} value={choices} onChange={(event) => setChoices(event.target.value)} />
          </Field>
          <Row gap="sm">
            <Button variant="primary" disabled={open.pending}>
              Open poll
            </Button>
            {open.error && (
              <span className="problem" role="alert">
                {open.error.message}
              </span>
            )}
          </Row>
        </Stack>
      </form>
    </Card>
  );
}
