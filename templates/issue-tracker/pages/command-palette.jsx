import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "flamingo/command";
import Kanban from "flamingo/icons/square-kanban";
import List from "flamingo/icons/list";
import Plus from "flamingo/icons/plus";
import { Dot, Mark } from "./issue-marks.jsx";
import { assigneeName, statusOf, VIEWS } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

/** ⌘K: every command, view, project and issue, to find by typing and run with Enter. */
export function CommandPalette({ open, onOpenChange, display, onDisplay, onScope, onIssue, onCreate }) {
  const { projects, issues } = useWorkspace();
  const does = (run) => () => {
    onOpenChange(false);
    run();
  };
  const other = display === "list" ? { name: "Board", Icon: Kanban } : { name: "List", Icon: List };

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput aria-label="Command or issue" placeholder="Type a command or search issues…" />
      <CommandList>
        <CommandEmpty>No matching commands or issues.</CommandEmpty>
        <CommandGroup heading="Commands">
          <CommandItem keywords={["add", "file"]} onSelect={does(onCreate)}>
            <Plus /> Create new issue <CommandShortcut>C</CommandShortcut>
          </CommandItem>
          <CommandItem onSelect={does(onDisplay)}>
            <other.Icon /> Switch to {other.name} view <CommandShortcut>B</CommandShortcut>
          </CommandItem>
        </CommandGroup>
        <CommandGroup heading="Go to">
          {VIEWS.map(({ id, title, Icon }) => (
            <CommandItem key={id} value={`view ${id}`} keywords={[title]} onSelect={does(() => onScope({ kind: "view", id }))}>
              <Icon /> {title}
            </CommandItem>
          ))}
          {projects.records.map(({ id, data }) => (
            <CommandItem key={id} value={`project ${id}`} keywords={[data.name]} onSelect={does(() => onScope({ kind: "project", id }))}>
              <Dot color={data.color} /> {data.name}
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandGroup heading="Issues">
          {issues.records.map((issue) => {
            const { identifier, title } = issue.data;
            const assignee = assigneeName(issue);
            return (
              <CommandItem key={issue.id} value={issue.id} keywords={[identifier, title, assignee]} onSelect={does(() => onIssue(identifier))}>
                <Mark of={statusOf(issue)} />
                <span className="issue-id">{identifier}</span>
                <span className="issue-title">{title}</span>
                <CommandShortcut>{assignee || "Unassigned"}</CommandShortcut>
              </CommandItem>
            );
          })}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
