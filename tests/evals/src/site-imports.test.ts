import { expect, it } from "vitest";
import { packagesImportedBy } from "./site-imports.ts";

it("lists the packages of every form of import, and neither the site's files nor types", () => {
  const app = `import { useState } from "react";
import {
  Chart,
  Sparkline,
} from "flamingo/charts";
import type { Polls } from "some-types";
import "./app.css";
import Row from "../parts/row";
export { Page } from 'flamingo/react';
const Editor = lazy(() => import("flamingo/editor"));
`;
  const page = `<script src="https://cdn.example/chart.js"></script><script type="module" src="./app.js"></script>`;
  expect([...packagesImportedBy([app, page])].sort()).toEqual([
    "flamingo/charts",
    "flamingo/editor",
    "flamingo/react",
    "https://cdn.example/chart.js",
    "react",
  ]);
});
