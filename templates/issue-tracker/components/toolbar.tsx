import type { RefObject } from "react";
import { Badge, Button, Kbd, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, SidebarTrigger, Tabs, TabsList, TabsTrigger } from "flamingo/react";
import Kanban from "flamingo/icons/square-kanban";
import List from "flamingo/icons/list";
import Plus from "flamingo/icons/plus";
import Search from "flamingo/icons/search";
import { PRIORITIES, SORTS, VIEWS, type Filters, type Scope } from "@/lib/issues";
import { useWorkspace } from "@/components/workspace";

interface ToolbarProps {
  scope: Scope;
  /** How many issues are shown. */
  count: number;
  filters: Filters;
  onFilters(filters: Filters): void;
  display: "list" | "board";
  onDisplay(display: "list" | "board"): void;
  onCreate(): void;
  searchRef: RefObject<HTMLInputElement | null>;
}

export function Toolbar({ scope, count, filters, onFilters, display, onDisplay, onCreate, searchRef }: ToolbarProps) {
  const { projects, cycles, labels } = useWorkspace();
  const title = {
    view: () => VIEWS.find(({ id }) => id === scope.id)?.title,
    project: () => projects.byId.get(scope.id)?.data.name,
    cycle: () => cycles.byId.get(scope.id)?.data.name,
  }[scope.kind]();
  const set =
    <Name extends keyof Filters>(name: Name) =>
    (value: Filters[Name]) =>
      onFilters({ ...filters, [name]: value });

  return (
    <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
      <SidebarTrigger aria-label="Views, teams and projects" />
      <h1 className="mr-1.5 flex items-center gap-2 text-sm font-semibold">
        {title} <Badge variant="secondary">{count}</Badge>
      </h1>
      <label className="flex h-7 shrink basis-52 items-center gap-1.5 rounded-md border border-input bg-background px-2 text-muted-foreground transition-shadow focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/22">
        <Search />
        <input ref={searchRef} className="w-full min-w-0 text-sm text-foreground outline-none" aria-label="Search issues" placeholder="Search issues…" value={filters.search} onChange={(event) => set("search")(event.target.value)} />
        <Kbd>/</Kbd>
      </label>
      <Select value={filters.priority} onValueChange={set("priority")}>
        <SelectTrigger size="sm" aria-label="Filter by priority">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={null}>All priorities</SelectItem>
          {PRIORITIES.map(({ id, label }) => (
            <SelectItem key={id} value={id}>
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select value={filters.label} onValueChange={set("label")}>
        <SelectTrigger size="sm" aria-label="Filter by label">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={null}>All labels</SelectItem>
          {labels.records.map(({ id, data }) => (
            <SelectItem key={id} value={id}>
              {data.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select value={filters.sort} onValueChange={set("sort")}>
        <SelectTrigger size="sm" aria-label="Sort issues">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {SORTS.map(({ value, label }) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <div className="ml-auto flex flex-wrap items-center gap-2 max-sm:w-full max-sm:justify-between">
        <Tabs value={display} onValueChange={onDisplay}>
          <TabsList aria-label="Display mode">
            <TabsTrigger value="list">
              <List /> List
            </TabsTrigger>
            <TabsTrigger value="board">
              <Kanban /> Board
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Button size="sm" onClick={onCreate}>
          <Plus />
          New Issue
        </Button>
      </div>
    </header>
  );
}
