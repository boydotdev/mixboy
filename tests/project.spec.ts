import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import JSZip from "jszip";

/** A minimal but real PCM WAV so the browser's decodeAudioData accepts it. */
function makeWav(seconds = 0.05, freq = 440, sampleRate = 8000): Buffer {
  const samples = Math.floor(seconds * sampleRate);
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    const s = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.3;
    buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.floor(s * 32767))), 44 + i * 2);
  }
  return buffer;
}

function tempFile(name: string, bytes: Buffer): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mixboy-")), name);
  fs.writeFileSync(file, bytes);
  return file;
}

// Set a range input to a value and fire the React onChange.
async function setRange(page: Page, selector: string, value: number): Promise<void> {
  await page.locator(selector).evaluate((element, v) => {
    const input = element as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, String(v));
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

async function addTone(page: Page): Promise<void> {
  await page.getByRole("button", { name: /add (first )?source/i }).first().click();
  await page.getByRole("button", { name: /Line-check tone/i }).click();
}

test("saves the current mix as a portable .mixboy download", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("textbox", { name: "Project name" }).fill("My Rough Mix");
  await addTone(page);

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "SAVE PROJECT" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("My-Rough-Mix.mixboy");

  const saved = await download.path();
  const zip = await JSZip.loadAsync(fs.readFileSync(saved));
  const manifestText = await zip.file("mixboy.json")!.async("string");
  const manifest = JSON.parse(manifestText);
  expect(manifest.app).toBe("mixboy");
  expect(manifest.kind).toBe("mixboy-project");
  expect(manifest.name).toBe("My Rough Mix");
  expect(manifest.strips).toHaveLength(1);
  expect(manifest.strips[0].source.kind).toBe("tone");
  await expect(page.locator(".notice-success")).toContainText(/Saved .*My Rough Mix/);
  await expect(page.locator(".project-state")).toHaveText("All changes saved");
});

test("SAVE PROJECT stays disabled until there is something to save", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "SAVE PROJECT" })).toBeDisabled();
  await addTone(page);
  await expect(page.getByRole("button", { name: "SAVE PROJECT" })).toBeEnabled();
});

test("restores strip order, settings, master, file, tone, and FxBoy routing", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Full save/load roundtrip runs once in desktop Chromium.");
  page.on("dialog", (dialog) => dialog.accept());
  await page.route("https://fx.boy.dev/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Fx fixture</title>" }),
  );
  await page.goto("/");

  // Build a mix: tone, file, and an FxBoy return routed from the tone.
  await addTone(page);
  await page.getByRole("button", { name: /add source$/i }).click();
  await page.locator(".file-option input[type=file]").setInputFiles({
    name: "kick.wav",
    mimeType: "audio/wav",
    buffer: makeWav(),
  });
  await page.getByRole("button", { name: /add source$/i }).click();
  await page.getByRole("button", { name: /boy tools/i }).click();
  await page.getByRole("button", { name: /FX.*DOCK NEW COPY/i }).click();
  await page.getByRole("button", { name: "Dismiss message" }).click();
  await page.getByRole("button", { name: "Collapse source dock" }).click();

  // Route the tone into FxBoy.
  await page.locator('summary[aria-label="Choose inputs for FxBoy"]').click();
  await page.getByRole("checkbox", { name: "Line check" }).check();
  await page.locator('summary[aria-label="Choose inputs for FxBoy"]').click();

  // Distinct settings we can assert after a reload.
  const toneStrip = page.getByTestId("channel-strip").first();
  await toneStrip.getByRole("textbox", { name: "Channel 1 name" }).fill("Bass DI");
  await toneStrip.getByRole("button", { name: "MUTE" }).click();
  await setRange(page, ".master-fader", -8);

  await expect(page.locator(".project-state")).toHaveText("Unsaved changes");

  // Save, then load the produced archive back.
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "SAVE PROJECT" }).click();
  const saved = await (await downloadPromise).path();
  await page.setInputFiles("[data-testid=project-file-input]", saved);

  await expect(page.locator(".notice-success")).toContainText(/Loaded/);
  // Order and names preserved.
  expect(
    await page.locator(".channel-name").evaluateAll((inputs) =>
      inputs.map((input) => (input as HTMLInputElement).value),
    ),
  ).toEqual(["Bass DI", "kick", "FxBoy"]);
  // Settings, master, and FxBoy routing restored.
  await expect(page.getByTestId("channel-strip").first().getByRole("button", { name: "MUTE" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".master-fader")).toHaveValue("-8");
  await expect(page.locator('summary[aria-label="Choose inputs for FxBoy"]')).toContainText("INPUTS1");
  await expect(page.locator(".project-state")).toHaveText("All changes saved");
});

test("restores a saved audio input as a disconnected strip with a reconnect control", async ({ page }) => {
  const zip = new JSZip();
  zip.file(
    "mixboy.json",
    JSON.stringify({
      app: "mixboy",
      kind: "mixboy-project",
      formatVersion: 1,
      name: "Studio session",
      createdAt: "2026-01-01T00:00:00.000Z",
      savedAt: "2026-01-02T00:00:00.000Z",
      master: { faderDb: -3 },
      strips: [
        { id: "dev-1", settings: { name: "Scarlett 2i2", trimDb: 0, faderDb: -6, pan: 0, muted: false, solo: false }, source: { kind: "device", label: "Scarlett 2i2", deviceId: "abc" } },
        { id: "tone-1", settings: { name: "Ref tone", trimDb: 0, faderDb: 0, pan: 0, muted: false, solo: false }, source: { kind: "tone", frequency: 440 } },
      ],
      docked: [],
    }),
  );
  const file = tempFile("studio.mixboy", await zip.generateAsync({ type: "nodebuffer" }));

  await page.goto("/");
  await page.setInputFiles("[data-testid=project-file-input]", file);
  await expect(page.locator(".notice-success")).toContainText(/need a reconnect gesture/);

  const deviceStrip = page.getByTestId("channel-strip").first();
  await expect(deviceStrip.locator(".channel-name")).toHaveValue("Scarlett 2i2");
  await expect(deviceStrip.locator(".source-health")).toHaveText("waiting");
  await expect(deviceStrip.locator(".source-health.health-live")).toHaveCount(0);
  await expect(deviceStrip.getByRole("button", { name: "Reconnect Scarlett 2i2" })).toBeVisible();
  await expect(page.locator(".master-fader")).toHaveValue("-3");
});

test("a canceled reconnect leaves the placeholder intact and truthful", async ({ page }) => {
  await page.addInitScript(() => {
    // A denied input never mutates the strip; simulate the user dismissing the prompt.
    Object.defineProperty(Object.getPrototypeOf(navigator.mediaDevices), "getUserMedia", {
      configurable: true,
      value: async () => {
        throw new DOMException("Permission denied", "NotAllowedError");
      },
    });
  });
  const zip = new JSZip();
  zip.file(
    "mixboy.json",
    JSON.stringify({
      app: "mixboy",
      kind: "mixboy-project",
      formatVersion: 1,
      name: "Studio session",
      createdAt: "2026-01-01T00:00:00.000Z",
      savedAt: "2026-01-02T00:00:00.000Z",
      master: { faderDb: 0 },
      strips: [
        { id: "dev-1", settings: { name: "USB mic", trimDb: 0, faderDb: 0, pan: 0, muted: false, solo: false }, source: { kind: "device", label: "USB mic" } },
      ],
      docked: [],
    }),
  );
  const file = tempFile("mic.mixboy", await zip.generateAsync({ type: "nodebuffer" }));

  await page.goto("/");
  await page.setInputFiles("[data-testid=project-file-input]", file);
  const strip = page.getByTestId("channel-strip").first();
  const reconnect = strip.getByRole("button", { name: "Reconnect USB mic" });
  await expect(reconnect).toBeVisible();

  await reconnect.click();
  await expect(page.locator(".notice")).toContainText(/Reconnect canceled/);
  // Still a disconnected placeholder — never silently downgraded or removed.
  await expect(reconnect).toBeVisible();
  await expect(strip.locator(".source-health")).toHaveText("waiting");
  await expect(page.getByTestId("channel-strip")).toHaveCount(1);
});

test("a malformed archive leaves the current mix intact", async ({ page }) => {
  page.on("dialog", (dialog) => dialog.accept());
  const file = tempFile("broken.mixboy", Buffer.from("this is not a zip archive"));

  await page.goto("/");
  await addTone(page);
  await page.getByTestId("channel-strip").first().getByRole("textbox", { name: "Channel 1 name" }).fill("Keeper");

  await page.setInputFiles("[data-testid=project-file-input]", file);
  await expect(page.locator(".notice-error")).toContainText(/your current mix is untouched/);
  // The live mix survived the failed load.
  await expect(page.getByTestId("channel-strip")).toHaveCount(1);
  await expect(page.locator(".channel-name")).toHaveValue("Keeper");
});

test("confirms before replacing a nonempty project and honors cancel", async ({ page }) => {
  const zip = new JSZip();
  zip.file(
    "mixboy.json",
    JSON.stringify({
      app: "mixboy",
      kind: "mixboy-project",
      formatVersion: 1,
      name: "Other",
      createdAt: "2026-01-01T00:00:00.000Z",
      savedAt: "2026-01-02T00:00:00.000Z",
      master: { faderDb: 0 },
      strips: [
        { id: "tone-x", settings: { name: "Other tone", trimDb: 0, faderDb: 0, pan: 0, muted: false, solo: false }, source: { kind: "tone", frequency: 220 } },
      ],
      docked: [],
    }),
  );
  const file = tempFile("other.mixboy", await zip.generateAsync({ type: "nodebuffer" }));

  await page.goto("/");
  await addTone(page);
  await page.getByTestId("channel-strip").first().getByRole("textbox", { name: "Channel 1 name" }).fill("Original");

  // Dismiss the overwrite confirmation — the current mix must be untouched.
  let sawConfirm = false;
  page.once("dialog", (dialog) => {
    sawConfirm = /replaced/i.test(dialog.message());
    void dialog.dismiss();
  });
  await page.setInputFiles("[data-testid=project-file-input]", file);
  await expect.poll(() => sawConfirm).toBe(true);
  await expect(page.locator(".channel-name")).toHaveValue("Original");
  await expect(page.getByTestId("channel-strip")).toHaveCount(1);
});

test("project controls are keyboard and screen-reader reachable", async ({ page }, testInfo) => {
  await page.goto("/");
  const region = page.getByRole("region", { name: "Project" });
  await expect(region).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Project name" })).toBeVisible();

  // Reachable and operable from the keyboard.
  const nameField = page.getByRole("textbox", { name: "Project name" });
  await nameField.fill("");
  await nameField.focus();
  await page.keyboard.type("Keyboard Mix");
  await expect(nameField).toHaveValue("Keyboard Mix");
  await addTone(page);
  await page.getByRole("button", { name: "SAVE PROJECT" }).focus();
  const downloadPromise = page.waitForEvent("download");
  await page.keyboard.press("Enter");
  expect((await downloadPromise).suggestedFilename()).toBe("Keyboard-Mix.mixboy");

  if (testInfo.project.name === "desktop") {
    const results = await new AxeBuilder({ page }).include(".project-bar").analyze();
    expect(results.violations.filter((violation) => violation.impact === "critical" || violation.impact === "serious")).toEqual([]);
  }
});
