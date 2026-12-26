import type { EvalTask } from "../task.ts";
import { clientProjects } from "./client-projects.ts";
import { collabBoard } from "./collab-board.ts";
import { guestbook } from "./guestbook.ts";
import { handbookSearch } from "./handbook-search.ts";
import { hiringBoard } from "./hiring-board.ts";
import { laptopRegister } from "./laptop-register.ts";
import { lunchMenu } from "./lunch-menu.ts";
import { meetingNotes } from "./meeting-notes.ts";
import { onCallGuide } from "./on-call-guide.ts";
import { openDealsReport } from "./open-deals-report.ts";
import { ordersLookup } from "./orders-lookup.ts";
import { ownNotes } from "./own-notes.ts";
import { partLibrary } from "./part-library.ts";
import { privateSalaries } from "./private-salaries.ts";
import { renameField } from "./rename-field.ts";
import { shiftHandover } from "./shift-handover.ts";
import { stockCheck } from "./stock-check.ts";
import { suggestionBox } from "./suggestion-box.ts";
import { supportLoad } from "./support-load.ts";
import { teamChores } from "./team-chores.ts";

export const TASKS: readonly EvalTask[] = [
  openDealsReport,
  renameField,
  ownNotes,
  privateSalaries,
  ordersLookup,
  suggestionBox,
  guestbook,
  collabBoard,
  supportLoad,
  stockCheck,
  onCallGuide,
  laptopRegister,
  shiftHandover,
  handbookSearch,
  partLibrary,
  meetingNotes,
  hiringBoard,
  teamChores,
  clientProjects,
  lunchMenu,
];
