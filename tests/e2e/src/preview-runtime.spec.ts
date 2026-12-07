import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "@playwright/test";

const RUNTIME_BUNDLE_PATH = resolve(import.meta.dirname, "../../../apps/cloudflare/dist-browser/preview-runtime.js");

test.describe("preview-runtime in real headless Chromium", () => {
  test("maintains stable monotonic refs, validates inputs/selects/uploads/checkboxes, resolves hidden aria-labelledby, and checks rendered innerText", async ({
    page,
  }) => {
    const runtimeJs = await readFile(RUNTIME_BUNDLE_PATH, "utf8");

    await page.setContent(`<!doctype html>
      <html>
        <head>
          <title>Runtime Fixture</title>
          <style>.secret-style { display: none; }</style>
        </head>
        <body>
          <span id="hidden-lbl" style="display:none">Hidden Accessible Label</span>
          <button id="labeled-btn" aria-labelledby="hidden-lbl">X</button>

          <div id="list">
            <button id="btn-a">Alpha</button>
            <button id="btn-b">Beta</button>
          </div>

          <input id="txt-ok" type="text" aria-label="Title" />
          <input id="txt-disabled" type="text" aria-label="Disabled Field" disabled />
          <input id="txt-readonly" type="text" aria-label="Readonly Field" readonly />
          <input id="chk-ok" type="checkbox" aria-label="Agree" />
          <input id="chk-disabled" type="checkbox" aria-label="Locked Agree" disabled />
          <input id="chk-cancelled" type="checkbox" aria-label="Guarded Agree" />

          <select id="sel-single" aria-label="Priority">
            <option value="low" selected>Low</option>
            <option value="high">High</option>
            <option value="locked" disabled>Locked</option>
          </select>

          <select id="sel-multi" multiple aria-label="Tags">
            <option value="a" selected>Tag A</option>
            <option value="b">Tag B</option>
            <option value="c">Tag C</option>
          </select>

          <input id="file-single" type="file" aria-label="Avatar" />
          <input id="file-multi" type="file" multiple aria-label="Attachments" />

          <div id="drag-item" draggable="true">Drag Me</div>
          <div id="drop-zone">Drop Here</div>

          <script>
            document.getElementById("chk-cancelled").addEventListener("click", (e) => {
              e.preventDefault();
            });
          </script>
        </body>
      </html>`);

    await page.evaluate(runtimeJs);

    // 1. Initial snapshot & hidden aria-labelledby resolution (#5162)
    const snap1 = await page.evaluate(() => {
      const rt = (window as unknown as { __flamingoPreview: { snapshot(): { yaml: string; refCount: number } } })
        .__flamingoPreview;
      return rt.snapshot();
    });
    expect(snap1.yaml).toContain('button "Hidden Accessible Label"');
    expect(snap1.yaml).toContain('button "Alpha"');
    expect(snap1.yaml).toContain('button "Beta"');

    const extractRef = (yaml: string, pattern: RegExp): string => {
      const m = pattern.exec(yaml);
      if (!m?.[1]) throw new Error(`Could not find ref matching ${pattern} in:\n${yaml}`);
      return m[1];
    };

    const refAlpha = extractRef(snap1.yaml, /button "Alpha" \[ref=(e\d+)\]/);
    const refBeta = extractRef(snap1.yaml, /button "Beta" \[ref=(e\d+)\]/);
    const refTxtOk = extractRef(snap1.yaml, /textbox "Title" \[ref=(e\d+)\]/);
    const refTxtDisabled = extractRef(snap1.yaml, /textbox "Disabled Field" \[disabled\] \[ref=(e\d+)\]/);
    const refTxtReadonly = extractRef(snap1.yaml, /textbox "Readonly Field" \[ref=(e\d+)\]/);
    const refChkOk = extractRef(snap1.yaml, /checkbox "Agree" \[ref=(e\d+)\]/);
    const refChkDisabled = extractRef(snap1.yaml, /checkbox "Locked Agree" \[disabled\] \[ref=(e\d+)\]/);
    const refChkCancelled = extractRef(snap1.yaml, /checkbox "Guarded Agree" \[ref=(e\d+)\]/);
    const refSelSingle = extractRef(snap1.yaml, /combobox "Priority" \[ref=(e\d+)\]/);
    const refSelMulti = extractRef(snap1.yaml, /listbox "Tags" \[ref=(e\d+)\]/);
    const refFileSingle = extractRef(snap1.yaml, /button "Avatar" \[ref=(e\d+)\]/);
    const refFileMulti = extractRef(snap1.yaml, /button "Attachments" \[ref=(e\d+)\]/);

    // 2. Stable monotonic refs across snapshots (#5150): remove Alpha, insert Gamma before Beta
    await page.evaluate(() => {
      document.getElementById("btn-a")?.remove();
      const gamma = document.createElement("button");
      gamma.id = "btn-c";
      gamma.textContent = "Gamma";
      document.getElementById("list")!.prepend(gamma);
    });

    const snap2 = await page.evaluate(() => {
      const rt = (window as unknown as { __flamingoPreview: { snapshot(): { yaml: string } } }).__flamingoPreview;
      return rt.snapshot();
    });
    const refBeta2 = extractRef(snap2.yaml, /button "Beta" \[ref=(e\d+)\]/);
    const refGamma = extractRef(snap2.yaml, /button "Gamma" \[ref=(e\d+)\]/);
    expect(refBeta2).toBe(refBeta);
    expect(refGamma).not.toBe(refAlpha);

    // Stale refAlpha must NOT resolve to Gamma!
    const staleAlpha = await page.evaluate((ref) => {
      const rt = (window as unknown as { __flamingoPreview: { resolveRef(r: string): unknown } }).__flamingoPreview;
      return rt.resolveRef(ref);
    }, refAlpha);
    expect(staleAlpha).toBeNull();

    // 3. fillElement rejects disabled, readonly, checkbox, button, and file inputs (#5151)
    const fillResults = await page.evaluate(
      (refs) => {
        const rt = (
          window as unknown as {
            __flamingoPreview: { fillElement(r: string, v: string): { ok: boolean; code?: string } };
          }
        ).__flamingoPreview;
        return {
          ok: rt.fillElement(refs.refTxtOk, "Hello"),
          disabled: rt.fillElement(refs.refTxtDisabled, "Nope"),
          readonly: rt.fillElement(refs.refTxtReadonly, "Nope"),
          checkbox: rt.fillElement(refs.refChkOk, "Nope"),
          file: rt.fillElement(refs.refFileSingle, "Nope"),
          txtOkVal: (document.getElementById("txt-ok") as HTMLInputElement).value,
          txtDisabledVal: (document.getElementById("txt-disabled") as HTMLInputElement).value,
          txtReadonlyVal: (document.getElementById("txt-readonly") as HTMLInputElement).value,
        };
      },
      { refTxtOk, refTxtDisabled, refTxtReadonly, refChkOk, refFileSingle },
    );
    expect(fillResults.ok.ok).toBe(true);
    expect(fillResults.txtOkVal).toBe("Hello");
    expect(fillResults.disabled.ok).toBe(false);
    expect(fillResults.readonly.ok).toBe(false);
    expect(fillResults.checkbox.ok).toBe(false);
    expect(fillResults.file.ok).toBe(false);
    expect(fillResults.txtDisabledVal).toBe("");
    expect(fillResults.txtReadonlyVal).toBe("");

    // 4. setChecked rejects disabled and respects preventDefault() without forcing .checked (#5151)
    const checkResults = await page.evaluate(
      (refs) => {
        const rt = (
          window as unknown as {
            __flamingoPreview: { setChecked(r: string, c: boolean): { ok: boolean; code?: string } };
          }
        ).__flamingoPreview;
        return {
          ok: rt.setChecked(refs.refChkOk, true),
          disabled: rt.setChecked(refs.refChkDisabled, true),
          cancelled: rt.setChecked(refs.refChkCancelled, true),
          okChecked: (document.getElementById("chk-ok") as HTMLInputElement).checked,
          disabledChecked: (document.getElementById("chk-disabled") as HTMLInputElement).checked,
          cancelledChecked: (document.getElementById("chk-cancelled") as HTMLInputElement).checked,
        };
      },
      { refChkOk, refChkDisabled, refChkCancelled },
    );
    expect(checkResults.ok.ok).toBe(true);
    expect(checkResults.okChecked).toBe(true);
    expect(checkResults.disabled.ok).toBe(false);
    expect(checkResults.disabledChecked).toBe(false);
    expect(checkResults.cancelled.ok).toBe(false);
    expect(checkResults.cancelledChecked).toBe(false);

    // 5. selectOption validates atomically and rejects multi-value on single <select> (#5152)
    const selectResults = await page.evaluate(
      (refs) => {
        const rt = (
          window as unknown as {
            __flamingoPreview: { selectOption(r: string, v: string[]): { ok: boolean; code?: string } };
          }
        ).__flamingoPreview;
        const multiSingle = rt.selectOption(refs.refSelSingle, ["low", "high"]);
        const missingSingle = rt.selectOption(refs.refSelSingle, ["nonexistent"]);
        const singleValAfterErrors = (document.getElementById("sel-single") as HTMLSelectElement).value;
        const partialMultiFail = rt.selectOption(refs.refSelMulti, ["b", "missing-tag"]);
        const multiSelectedAfterFail = Array.from(
          (document.getElementById("sel-multi") as HTMLSelectElement).selectedOptions,
        ).map((o) => o.value);
        const multiOk = rt.selectOption(refs.refSelMulti, ["b", "c"]);
        const multiSelectedAfterOk = Array.from(
          (document.getElementById("sel-multi") as HTMLSelectElement).selectedOptions,
        ).map((o) => o.value);
        return {
          multiSingle,
          missingSingle,
          singleValAfterErrors,
          partialMultiFail,
          multiSelectedAfterFail,
          multiOk,
          multiSelectedAfterOk,
        };
      },
      { refSelSingle, refSelMulti },
    );
    expect(selectResults.multiSingle.ok).toBe(false);
    expect(selectResults.missingSingle.ok).toBe(false);
    expect(selectResults.singleValAfterErrors).toBe("low");
    expect(selectResults.partialMultiFail.ok).toBe(false);
    expect(selectResults.multiSelectedAfterFail).toEqual(["a"]); // untouched on failure!
    expect(selectResults.multiOk.ok).toBe(true);
    expect(selectResults.multiSelectedAfterOk).toEqual(["b", "c"]);

    // 6. uploadFiles enforces single vs multiple file cardinality (#5160)
    const uploadResults = await page.evaluate(
      (refs) => {
        const rt = (
          window as unknown as {
            __flamingoPreview: {
              uploadFiles(
                r: string,
                files: Array<{ name: string; mimeType: string; contentBase64: string }>,
              ): { ok: boolean; code?: string };
            };
          }
        ).__flamingoPreview;
        const twoFiles = [
          { name: "one.txt", mimeType: "text/plain", contentBase64: btoa("1") },
          { name: "two.txt", mimeType: "text/plain", contentBase64: btoa("2") },
        ];
        return {
          singleRejectsTwo: rt.uploadFiles(refs.refFileSingle, twoFiles),
          multiAcceptsTwo: rt.uploadFiles(refs.refFileMulti, twoFiles),
          singleFileCount: (document.getElementById("file-single") as HTMLInputElement).files?.length ?? 0,
          multiFileCount: (document.getElementById("file-multi") as HTMLInputElement).files?.length ?? 0,
        };
      },
      { refFileSingle, refFileMulti },
    );
    expect(uploadResults.singleRejectsTwo.ok).toBe(false);
    expect(uploadResults.singleFileCount).toBe(0);
    expect(uploadResults.multiAcceptsTwo.ok).toBe(true);
    expect(uploadResults.multiFileCount).toBe(2);

    // 7. hasText does NOT fall back to textContent when rendered body is empty (#5159)
    await page.setContent(`<!doctype html>
      <html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
        <style>.hidden { display: none; }</style>
        <div class="hidden">SECRET_HIDDEN_TEXT</div>
        <script>const SECRET_SCRIPT_TEXT = "DO_NOT_MATCH";</script>
      </body></html>`);
    await page.evaluate(runtimeJs);
    const hasTextChecks = await page.evaluate(() => {
      const rt = (window as unknown as { __flamingoPreview: { hasText(s: string): boolean } }).__flamingoPreview;
      return {
        hidden: rt.hasText("SECRET_HIDDEN_TEXT"),
        script: rt.hasText("DO_NOT_MATCH"),
      };
    });
    expect(hasTextChecks).toEqual({ hidden: false, script: false });

    // 8. CDP Emulation.setDeviceMetricsOverride preserves viewport without reloading DOM state (#5140)
    await page.evaluate(() => {
      (window as unknown as { __canary: string }).__canary = "alive";
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
      screenOrientation: { type: "portraitPrimary", angle: 0 },
    });
    const afterCdp = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      canary: (window as unknown as { __canary?: string }).__canary,
    }));
    await cdp.detach();
    expect(afterCdp).toEqual({ width: 390, height: 844, canary: "alive" });
  });
});
