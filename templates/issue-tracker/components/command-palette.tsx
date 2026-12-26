import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "flamingo/command";
import Kanban from "flamingo/icons/square-kanban";
import List from "flamingo/icons/list";
import Plus from "flamingo/icons/plus";
import { Dot, Identifier, Mark } from "@/components/issue-marks";
import { assigneeName, statusOf, VIEWS, type Scope } from "@/lib/issues";
import { useWorkspace } from "@/components/workspace";

interface CommandPaletteProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  display: "list" | "board";
  /** Switches to the other. */
  onDisplay(): void;
  onScope(scope: Scope): void;
  onIssue(identifier: string): void;
  onCreate(): void;
}

/** ⌘K: every command, view, project and issue, to find by typing and run with Enter. */
export function CommandPalette({ open, onOpenChange, display, onDisplay, onScope, onIssue, onCreate }: CommandPaletteProps) {
  const { projects, issues } = useWorkspace();
  const does = (run: () => void) => () => {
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
              <Dot color={data.color} className="mx-1.25" /> {data.name}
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
                <Identifier of={issue} />
                <span className="min-w-0 flex-1 truncate">{title}</span>
                <CommandShortcut>{assignee || "Unassigned"}</CommandShortcut>
              </CommandItem>
            );
          })}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
