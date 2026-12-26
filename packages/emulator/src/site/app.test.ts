import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalAppBuilder } from "./app.ts";

/** Called when a build has read the files, before anyone has what it made. */
const onBuilt = vi.fn<() => Promise<void>>();

vi.mock("@flamingo/site-build", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@flamingo/site-build")>();
  const buildSiteApp: typeof actual.buildSiteApp = async (input) => {
    const result = await actual.buildSiteApp(input);
    await onBuilt();
    return result;
  };
  return { ...actual, buildSiteApp };
});

let siteDir: string;
beforeEach(async () => {
  siteDir = join(await mkdtemp(join(tmpdir(), "flamingo-local-app-")), "site");
  await mkdir(siteDir);
  onBuilt.mockReset().mockResolvedValue();
});
afterEach(() => rm(join(siteDir, ".."), { recursive: true, force: true }));

const save = (text: string) => writeFile(join(siteDir, "app.jsx"), text);
const build = (builder: LocalAppBuilder) => builder.build({ siteDir, ignore: [] }, { projectDir: join(siteDir, ".."), dir: "site", spa: true });

it("builds again when a file was saved during a build, for all who wait for it", async () => {
  await save("");
  onBuilt.mockImplementationOnce(() => save("export default () => <p>Saved</p>;\n"));
  const builder = new LocalAppBuilder();
  const apps = await Promise.all([build(builder), build(builder)]);
  for (const app of apps) expect(app!.result).toMatchObject({ ok: true });
  expect(onBuilt).toHaveBeenCalledTimes(2);

  await build(builder);
  expect(onBuilt).toHaveBeenCalledTimes(2);
});

it("does with what there is when files never stop changing", async () => {
  let saves = 0;
  await save("export default () => null;\n");
  onBuilt.mockImplementation(() => save(`export default () => "${"x".repeat(++saves)}";\n`));
  expect((await build(new LocalAppBuilder()))!.result).toMatchObject({ ok: true });
  expect(onBuilt).toHaveBeenCalledTimes(5);
});
