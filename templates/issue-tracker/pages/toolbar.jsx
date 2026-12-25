import { Badge, Button, Kbd, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, SidebarTrigger, Tabs, TabsList, TabsTrigger } from "flamingo/react";
import Kanban from "flamingo/icons/square-kanban";
import List from "flamingo/icons/list";
import Plus from "flamingo/icons/plus";
import Search from "flamingo/icons/search";
import { PRIORITIES, SORTS, VIEWS } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

export function Toolbar({ scope, count, filters, onFilters, display, onDisplay, onCreate, searchRef }) {
  const { projects, cycles, labels } = useWorkspace();
  const title = {
    view: () => VIEWS.find(({ id }) => id === scope.id).title,
    project: () => projects.byId.get(scope.id)?.data.name,
    cycle: () => cycles.byId.get(scope.id)?.data.name,
  }[scope.kind]();
  const set = (name) => (value) => onFilters({ ...filters, [name]: value });

  return (
    <header className="toolbar">
      <SidebarTrigger aria-label="Views, teams and projects" />
      <h1 className="toolbar-title">
        {title} <Badge variant="secondary">{count}</Badge>
      </h1>
      <label className="search">
        <Search />
        <input ref={searchRef} aria-label="Search issues" placeholder="Search issues…" value={filters.search} onChange={(event) => set("search")(event.target.value)} />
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
      <div className="toolbar-right">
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
