import { Badge, Button, Kbd, Select, Tabs } from "flamingo/react";
import Kanban from "flamingo/icons/square-kanban";
import List from "flamingo/icons/list";
import Plus from "flamingo/icons/plus";
import Search from "flamingo/icons/search";
import { PRIORITIES, SORTS, VIEWS } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

const DISPLAYS = [
  { value: "list", label: <><List /> List</> },
  { value: "board", label: <><Kanban /> Board</> },
];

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
      <h1 className="toolbar-title">
        {title} <Badge>{count}</Badge>
      </h1>
      <label className="search">
        <Search />
        <input ref={searchRef} aria-label="Search issues" placeholder="Search issues…" value={filters.search} onChange={(event) => set("search")(event.target.value)} />
        <Kbd>/</Kbd>
      </label>
      <Select
        size="sm"
        aria-label="Filter by priority"
        value={filters.priority}
        onChange={set("priority")}
        options={[{ value: null, label: "All priorities" }, ...PRIORITIES.map(({ id, label }) => ({ value: id, label }))]}
      />
      <Select
        size="sm"
        aria-label="Filter by label"
        value={filters.label}
        onChange={set("label")}
        options={[{ value: null, label: "All labels" }, ...labels.records.map(({ id, data }) => ({ value: id, label: data.name }))]}
      />
      <Select size="sm" aria-label="Sort issues" value={filters.sort} onChange={set("sort")} options={SORTS} />
      <div className="toolbar-right">
        <Tabs aria-label="Display mode" tabs={DISPLAYS} value={display} onChange={onDisplay} />
        <Button size="sm" variant="primary" icon={<Plus />} onClick={onCreate}>
          New Issue
        </Button>
      </div>
    </header>
  );
}
