import { useState } from "react";
import { Button, Input, Row, Select, toast } from "flamingo/react";

export function RepositoryPicker({ pulse: { connected, name, names, load, activity } }) {
  const [text, setText] = useState(name ?? "");

  const submit = (event) => {
    event.preventDefault();
    const typed = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)\/?$/.exec(text.trim())?.[1];
    if (typed) load(typed);
    else toast({ title: "Enter a valid repository", description: 'Use the format "owner/repo", such as cloudflare/workerd.', variant: "warning" });
  };

  return (
    <form onSubmit={submit}>
      <Row gap="sm">
        <Select
          size="sm"
          aria-label="Repository presets"
          placeholder="Quick switch repo"
          value={name ?? null}
          onChange={load}
          options={names.map((value) => ({ value, label: value }))}
        />
        <Input
          size="sm"
          className="repository"
          placeholder="owner/repo"
          aria-label="GitHub repository (owner/repo)"
          spellCheck={false}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" size="sm" disabled={!connected || activity.loading}>
          {activity.loading ? "Loading…" : "Load repo"}
        </Button>
      </Row>
    </form>
  );
}
