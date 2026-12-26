import { Badge, Card, CardContent, Empty, Row, Skeleton, Stack } from "flamingo/react";
import { useNavigate } from "flamingo/router";
import { TaskCard } from "@/components/task-card";
import { channelOf, columnOf, COLUMNS, useTasks, type Task } from "@/lib/tasks";

/** The tasks of `channel`, or of all of them, by how far they are. */
export function Columns({ channel }: { channel?: string }) {
  const navigate = useNavigate();
  const { records, error, loading } = useTasks();
  if (error) return <Empty role="alert">{error.code === "RULE_DENIED" ? "Members of the organization see the board" : error.message}</Empty>;

  const tasks = records.filter((task) => !channel || channelOf(task) === channel).sort((a, b) => a.path.localeCompare(b.path));
  const open = ({ path }: Task) => navigate({ to: ".", search: { task: path }, replace: true });
  return (
    <div className="grid items-start gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {COLUMNS.map((column) => (
        <Column key={column.name} column={column} loading={loading} tasks={tasks.filter((task) => columnOf(task) === column.name)} onOpen={open} />
      ))}
    </div>
  );
}

interface ColumnProps {
  column: (typeof COLUMNS)[number];
  tasks: Task[];
  loading: boolean;
  onOpen: (task: Task) => void;
}

function Column({ column: { name, Icon, none }, tasks, loading, onOpen }: ColumnProps) {
  return (
    <Card>
      <CardContent role="region" aria-label={name}>
        <Stack gap="sm">
          <Row between nowrap>
            <h2 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
              <Icon /> {name}
            </h2>
            <Badge variant="secondary">{tasks.length}</Badge>
          </Row>
          {loading && <Skeleton height={96} />}
          {tasks.map((task) => (
            <TaskCard key={task.path} task={task} onOpen={() => onOpen(task)} />
          ))}
          {!loading && tasks.length === 0 && <p className="text-xs text-muted-foreground">{none}</p>}
        </Stack>
      </CardContent>
    </Card>
  );
}
