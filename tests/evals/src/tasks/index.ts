import type { EvalTask } from "../task.ts";
import { collabBoard } from "./collab-board.ts";
import { guestbook } from "./guestbook.ts";
import { openDealsReport } from "./open-deals-report.ts";
import { ordersLookup } from "./orders-lookup.ts";
import { ownNotes } from "./own-notes.ts";
import { privateSalaries } from "./private-salaries.ts";
import { renameField } from "./rename-field.ts";
import { suggestionBox } from "./suggestion-box.ts";

export const TASKS: readonly EvalTask[] = [
  openDealsReport,
  renameField,
  ownNotes,
  privateSalaries,
  ordersLookup,
  suggestionBox,
  guestbook,
  collabBoard,
];
