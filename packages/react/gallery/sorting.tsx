/** `flamingo/sortable`. */
import { useState } from "react";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Row, Stack } from "../src/index.ts";
import { Board, rankBetween, SortableList } from "../src/sortable/index.ts";

interface Task {
  id: string;
  data: { title: string; state: string; rank: string };
}

const COLUMNS = [{ id: "todo", title: "To do", actions: <Button variant="ghost" size="icon-sm" aria-label="Add">+</Button> }, { id: "doing", title: "Doing" }, { id: "done", title: "Done" }] as const;

let rank: string | undefined;
const TASKS: Task[] = [
  ["Sand the boards", "todo"],
  ["Buy paint", "todo"],
  ["Choose a color", "todo"],
  ["Measure the fence, with the gate and the part behind the shed", "done"],
].map(([title, state], index) => ({ id: `task_${index}`, data: { title: title!, state: state!, rank: (rank = rankBetween(rank, null)) } }));

const byRank = (a: Task, b: Task) => (a.data.rank < b.data.rank ? -1 : 1);

export function Sorting() {
  const [tasks, setTasks] = useState(TASKS);
  const [steps, setSteps] = useState(["One", "Two", "Three"].map((id) => ({ id })));
  const [moved, setMoved] = useState("");
  const [opened, setOpened] = useState(0);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Dragged into order</CardTitle>
      </CardHeader>
      <CardContent>
        <Stack>
          <Board
            aria-label="Fence"
            columns={COLUMNS}
            items={tasks}
            columnOf={(task) => task.data.state}
            onMove={(task, { column, previous, next }) => {
              setMoved([task, previous, next].map((one) => one?.data.title.split(" ")[0] ?? "-").join(" ") + ` ${column}`);
              const data = { ...task.data, state: column, rank: rankBetween(previous?.data.rank, next?.data.rank) };
              setTasks((tasks) => tasks.map((one) => (one.id === task.id ? { ...one, data } : one)).sort(byRank));
            }}
          >
            {(task) => (
              <Stack gap="sm">
                <span>{task.data.title}</span>
                <Row>
                  <Badge variant="secondary">Fence</Badge>
                  <Button variant="outline" size="sm" onClick={() => setOpened((opened) => opened + 1)}>Open</Button>
                </Row>
              </Stack>
            )}
          </Board>
          <SortableList
            aria-label="Steps"
            items={steps}
            onMove={async (step, { previous }) => {
              await new Promise((resolve) => setTimeout(resolve, 1000));
              if (step.id === "Three") throw new Error("Three stays the last");
              setSteps((steps) => {
                const others = steps.filter(({ id }) => id !== step.id);
                return others.toSpliced(previous ? others.indexOf(previous) + 1 : 0, 0, step);
              });
            }}
          >
            {(step) => step.id}
          </SortableList>
          <output data-testid="moved" hidden>{moved}</output>
          <output data-testid="opened" hidden>{opened}</output>
        </Stack>
      </CardContent>
    </Card>
  );
}
