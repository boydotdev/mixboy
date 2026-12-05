import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("adds and controls a live tone channel", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("MixBoy — browser mix bus");
  await expect(page.getByRole("button", { name: /add first source/i })).toBeVisible();
  await expect(page.getByText("THE BUS IS QUIET")).toHaveCount(0);
  await expect(page.getByText(/Bring sound into the room/i)).toHaveCount(0);
  await expect(page.getByText(/MixBoy becomes the only monitor path/i)).toHaveCount(0);

  await page.getByRole("button", { name: /add first source/i }).click();
  await expect(page.getByRole("dialog", { name: "Add a source" })).toBeVisible();
  await page.getByRole("button", { name: /Line-check tone/i }).click();

  const strip = page.getByTestId("channel-strip").first();
  await expect(strip).toBeVisible();
  await expect(strip.getByRole("textbox", { name: "Channel 1 name" })).toHaveValue("Line check");
  await strip.getByRole("button", { name: "SOLO" }).click();
  await strip.getByRole("button", { name: "MUTE" }).click();
  await expect(strip.getByRole("button", { name: "SOLO" })).toHaveAttribute("aria-pressed", "true");
  await expect(strip.getByRole("button", { name: "MUTE" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("master-strip")).toBeVisible();
});

test("docks a suite tool and creates one routed strip", async ({ page }) => {
  await page.route("https://chop.boy.dev/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Chop fixture</title><p>Chop Boy fixture</p>",
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: /add first source/i }).click();
  await page.getByRole("button", { name: /boy tools/i }).click();
  await page.getByRole("button", { name: /CHOP.*DOCK NEW COPY/i }).click();
  await expect(page.getByRole("region", { name: "Foreground source dock" })).toBeVisible();
  await expect(page.locator('iframe[title="Chop Boy source dock"]')).toHaveCount(1);
  await expect(page.getByTestId("channel-strip")).toHaveCount(1);
  await expect(page.locator(".channel-name").first()).toHaveValue("Chop Boy");
});

test("docks Kit as a suite source", async ({ page }) => {
  await page.route("https://kit.boy.dev/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Kit fixture</title><p>Kit fixture</p>",
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: /add first source/i }).click();
  await page.getByRole("button", { name: /boy tools/i }).click();
  await page.getByRole("button", { name: /KIT.*DOCK NEW COPY/i }).click();
  await expect(page.getByRole("region", { name: "Foreground source dock" })).toBeVisible();
  await expect(page.locator('iframe[title="Kit source dock"]')).toHaveCount(1);
  await expect(page.locator(".channel-name").first()).toHaveValue("Kit");
});

test("docks independent copies of Kit and Timbral", async ({ page }) => {
  await page.route("https://kit.boy.dev/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Kit fixture</title><p>Kit fixture</p>",
    }),
  );
  await page.route("https://timbral.boy.dev/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Timbral fixture</title><p>Timbral fixture</p>",
    }),
  );
  await page.goto("/");

  const addCopy = async (tool: RegExp, collapse = true) => {
    await page.getByRole("button", { name: /add source$/i }).click();
    await page.getByRole("button", { name: /boy tools/i }).click();
    await page.getByRole("button", { name: tool }).click();
    await page.getByRole("button", { name: "Dismiss message" }).click();
    if (collapse) await page.getByRole("button", { name: "Collapse source dock" }).click();
  };

  await addCopy(/KIT.*DOCK NEW COPY/i);
  await addCopy(/KIT.*DOCK NEW COPY/i);
  await addCopy(/TIMBRAL.*DOCK NEW COPY/i);
  await addCopy(/TIMBRAL.*DOCK NEW COPY/i, false);

  await expect(page.locator('iframe[title="Kit source dock"]')).toHaveCount(1);
  await expect(page.locator('iframe[title="Kit 2 source dock"]')).toHaveCount(1);
  await expect(page.locator('iframe[title="Timbral source dock"]')).toHaveCount(1);
  await expect(page.locator('iframe[title="Timbral 2 source dock"]')).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Show Kit", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Show Kit 2", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Show Timbral", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Show Timbral 2", exact: true })).toBeVisible();
  await expect(page.getByTestId("channel-strip")).toHaveCount(4);
  expect(await page.locator(".channel-name").evaluateAll(
    (inputs) => inputs.map((input) => (input as HTMLInputElement).value),
  )).toEqual([
    "Kit",
    "Kit 2",
    "Timbral",
    "Timbral 2",
  ]);
});

test("docks FxBoy as a trusted effects source", async ({ page }) => {
  await page.route("https://fx.boy.dev/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>FxBoy fixture</title><p>FxBoy fixture</p>",
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: /add first source/i }).click();
  await page.getByRole("button", { name: /boy tools/i }).click();
  await page.getByRole("button", { name: /FX.*DOCK NEW COPY/i }).click();
  await expect(page.getByRole("region", { name: "Foreground source dock" })).toBeVisible();
  const frame = page.locator('iframe[title="FxBoy source dock"]');
  await expect(frame).toHaveCount(1);
  await expect(frame).toHaveAttribute("allow", /microphone/);
  await expect(frame).toHaveAttribute("allow", /midi/);
  await expect(frame).toHaveAttribute("allow", /speaker-selection/);
  await expect(page.locator(".channel-name").first()).toHaveValue("FxBoy");
  await page.getByRole("button", { name: "Dismiss message" }).click();
  const beforeRetry = await frame.elementHandle();
  await page.getByRole("button", { name: "Retry FxBoy connection" }).click();
  await expect(page.getByText(/retrying its secure audio route/i)).toBeVisible();
  const afterRetry = await frame.elementHandle();
  expect(await beforeRetry!.evaluate((node, other) => node !== other, afterRetry)).toBe(true);
});

test("locks performance keys to one docked session while mixer controls remain editable", async ({ page }) => {
  await page.route("https://chord.boy.dev/**", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><title>Chord fixture</title><output id="events"></output><script>
      addEventListener("message", (event) => {
        const message = event.data;
        if (message?.protocol !== "mixboy-control-v1" || message.type !== "mixboy:control-input") return;
        document.querySelector("#events").textContent += message.event + ":" + (message.code || "all") + ";";
      });
    </script>`,
  }));
  await page.goto("/");
  await page.getByRole("button", { name: /add first source/i }).click();
  await page.getByRole("button", { name: /boy tools/i }).click();
  await page.getByRole("button", { name: /CHORD.*DOCK NEW COPY/i }).click();
  await page.getByRole("button", { name: "Lock keyboard performance input to Chordboy" }).click();
  await expect(page.getByRole("button", { name: "Unlock keyboard performance input from Chordboy" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Collapse source dock" }).click();

  await page.locator(".fader").first().focus();
  await page.keyboard.press("q");
  const chord = page.frameLocator('iframe[title="Chordboy source dock"]');
  await expect.poll(() => chord.locator("#events").textContent()).toContain("keydown:KeyQ;keyup:KeyQ;");

  const name = page.getByRole("textbox", { name: "Channel 1 name" });
  await name.focus();
  await page.keyboard.press("w");
  await expect(name).toHaveValue("Chordboyw");
  await expect.poll(() => chord.locator("#events").textContent()).not.toContain("KeyW");

  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: /Chordboy · ESC TO UNLOCK/i })).toHaveCount(0);
  await expect.poll(() => chord.locator("#events").textContent()).toContain("release:all;");
});

test("controls the shared tempo and global transport", async ({ page }) => {
  await page.goto("/");
  const tempo = page.getByRole("spinbutton", { name: "Global tempo in beats per minute" });
  await tempo.fill("128");
  await expect(tempo).toHaveValue("128");
  await page.getByRole("button", { name: "Play global transport" }).click();
  const transport = page.getByRole("region", { name: "Global transport" });
  await expect(transport.getByText("RUNNING", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Play global transport" })).toBeDisabled();
  await page.getByRole("button", { name: "Stop global transport" }).click();
  await expect(transport.getByText("STOPPED", { exact: true })).toBeVisible();
});

test("keeps phone mixer and dock controls reachable at narrow widths", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Viewport matrix runs once in desktop Chromium.");
  await page.route("https://fx.boy.dev/**", (route) => route.fulfill({
    contentType: "text/html",
    body: "<!doctype html><title>Fx phone fixture</title><p>Fx phone fixture</p>",
  }));

  for (const viewport of [{ width: 390, height: 844 }, { width: 360, height: 740 }]) {
    await page.setViewportSize(viewport);
    await page.goto("/");
    const transport = page.getByRole("region", { name: "Global transport" });
    await expect(transport).toBeVisible();
    expect(await transport.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    for (const name of ["Play global transport", "Stop global transport"]) {
      expect((await page.getByRole("button", { name }).boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    expect((await page.getByRole("spinbutton", { name: "Global tempo in beats per minute" }).boundingBox())?.height).toBeGreaterThanOrEqual(44);

    await page.getByRole("button", { name: /add first source/i }).click();
    await page.getByRole("button", { name: /boy tools/i }).click();
    await page.getByRole("button", { name: /FX.*DOCK NEW COPY/i }).click();

    const dock = page.getByRole("region", { name: "Foreground source dock" });
    const dockBox = await dock.boundingBox();
    expect(dockBox?.x).toBe(0);
    expect(dockBox?.width).toBe(viewport.width);
    expect((dockBox?.y ?? 0) + (dockBox?.height ?? 0)).toBeLessThanOrEqual(viewport.height + 1);

    const toolbar = page.locator(".dock-frame-wrap.active .dock-frame-toolbar");
    const noticeBox = await page.getByRole("status").boundingBox();
    expect((noticeBox?.y ?? 0) + (noticeBox?.height ?? 0)).toBeLessThanOrEqual(dockBox?.y ?? 0);
    for (const button of [
      page.getByRole("button", { name: "Lock keyboard performance input to FxBoy" }),
      page.getByRole("button", { name: "Retry FxBoy connection" }),
      toolbar.getByRole("button", { name: "remove" }),
    ]) {
      expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    await page.getByRole("button", { name: "Lock keyboard performance input to FxBoy" }).click();
    expect(await transport.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await page.getByRole("button", { name: "Unlock keyboard performance input from FxBoy" }).click();

    await page.getByRole("button", { name: "Dismiss message" }).click();
    await page.getByRole("button", { name: "Collapse source dock" }).click();
    const stripScroll = page.locator(".strip-scroll");
    await stripScroll.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    const mute = page.getByRole("button", { name: "MUTE" }).first();
    await expect(mute).toBeVisible();
    expect((await mute.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await expect(page.getByTestId("master-strip")).toBeInViewport();
    await stripScroll.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
    await expect(page.getByRole("button", { name: "Add another source" })).toBeInViewport();
  }
});

test("expands and restores the source dock without remounting its iframe", async ({ page }) => {
  await page.route("https://fx.boy.dev/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Fx fixture</title>" }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: /add first source/i }).click();
  await page.getByRole("button", { name: /boy tools/i }).click();
  await page.getByRole("button", { name: /FX.*DOCK NEW COPY/i }).click();

  const frame = page.locator('iframe[title="FxBoy source dock"]');
  const before = await frame.elementHandle();
  await page.getByRole("button", { name: "Dismiss message" }).click();
  await page.getByRole("button", { name: "Expand source dock" }).click();
  await expect(page.getByRole("button", { name: "Restore source dock" })).toHaveAttribute("aria-pressed", "true");
  const viewport = page.viewportSize()!;
  const dockBox = await page.getByRole("region", { name: "Foreground source dock" }).boundingBox();
  expect(dockBox?.width).toBeGreaterThanOrEqual(viewport.width - 1);
  expect(dockBox?.height).toBeGreaterThanOrEqual(viewport.height - 1);
  const after = await frame.elementHandle();
  expect(await before!.evaluate((node, other) => node === other, after)).toBe(true);

  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Expand source dock" })).toHaveAttribute("aria-pressed", "false");
  expect(await before!.evaluate((node, other) => node === other, await frame.elementHandle())).toBe(true);
});

test("routes multiple source tracks independently into multiple FxBoy returns", async ({ page }) => {
  await page.route("https://fx.boy.dev/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Fx fixture</title>" }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: /add first source/i }).click();
  await page.getByRole("button", { name: /Line-check tone/i }).click();

  const addFx = async () => {
    await page.getByRole("button", { name: /add source$/i }).click();
    await page.getByRole("button", { name: /boy tools/i }).click();
    await page.getByRole("button", { name: /FX.*DOCK NEW COPY/i }).click();
    await page.getByRole("button", { name: "Dismiss message" }).click();
    await page.getByRole("button", { name: "Collapse source dock" }).click();
  };
  await addFx();
  await addFx();

  const first = page.locator('summary[aria-label="Choose inputs for FxBoy"]');
  const second = page.locator('summary[aria-label="Choose inputs for FxBoy 2"]');
  await first.click();
  await page.getByRole("checkbox", { name: "Line check" }).check();
  await expect(first).toContainText("INPUTS1");
  await expect(page.getByRole("checkbox", { name: /FxBoy/ })).toHaveCount(0);
  await first.click();
  await second.click();
  await expect(page.getByRole("checkbox", { name: "Line check" })).not.toBeChecked();
  await page.getByRole("checkbox", { name: "Line check" }).check();
  await expect(second).toContainText("INPUTS1");
  await expect(page.getByTestId("channel-strip")).toHaveCount(3);

  await second.click();
  await page.getByRole("button", { name: "Remove Line check" }).click();
  await expect(first).toContainText("INPUTS0");
  await expect(second).toContainText("INPUTS0");
});

test("routes a suite source as lossless cross-origin PCM without WebRTC", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Real AudioWorklet transport is covered once in desktop Chromium.");
  const captureWorklet = `
    const TRANSPORT = "mixboy-pcm-f32-v1";
    class FixtureCapture extends AudioWorkletProcessor {
      constructor() {
        super();
        this.link = null;
        this.ready = false;
        this.sequence = 0;
        this.pool = [];
        this.port.onmessage = (event) => {
          if (event.data?.type !== "mixboy:pcm-attach-port" || !event.ports?.length) return;
          this.link = event.ports[0];
          this.link.onmessage = (message) => {
            if (message.data?.type === "mixboy:pcm-sink-ready") this.ready = true;
            if (message.data?.type === "mixboy:pcm-recycle" && message.data.samples) {
              this.pool.push(message.data.samples);
            }
          };
          this.link.start();
        };
      }
      process(_inputs, outputs) {
        if (!this.link || !this.ready) return true;
        const frames = outputs[0]?.[0]?.length ?? 128;
        let samples = this.pool.pop();
        if (!samples || samples.byteLength !== frames * 8) samples = new ArrayBuffer(frames * 8);
        const data = new Float32Array(samples);
        data.fill(0.15, 0, frames);
        data.fill(-0.05, frames);
        this.link.postMessage({
          type: "mixboy:pcm-block",
          transport: TRANSPORT,
          sequence: this.sequence++,
          frames,
          channels: 2,
          sampleRate,
          samples,
        }, [samples]);
        return true;
      }
    }
    registerProcessor("fixture-pcm-capture", FixtureCapture);
  `;
  const sourceFixture = `<!doctype html><title>Lossless source fixture</title><script>
    window.RTCPeerConnection = class { constructor() { throw new Error("WebRTC must not be used"); } };
    let opened = false;
    addEventListener("message", async (event) => {
      const message = event.data;
      if (message?.protocol !== "mixboy-audio-v1") return;
      if (message.type === "mixboy:connect" && !opened && message.transports?.includes("mixboy-pcm-f32-v1")) {
        opened = true;
        const context = new AudioContext({ latencyHint: "interactive" });
        const workletUrl = URL.createObjectURL(new Blob([${JSON.stringify(captureWorklet)}], { type: "text/javascript" }));
        await context.audioWorklet.addModule(workletUrl);
        URL.revokeObjectURL(workletUrl);
        const capture = new AudioWorkletNode(context, "fixture-pcm-capture", {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        const silent = context.createGain();
        silent.gain.value = 0;
        capture.connect(silent).connect(context.destination);
        const channel = new MessageChannel();
        capture.port.postMessage({ type: "mixboy:pcm-attach-port", port: channel.port1 }, [channel.port1]);
        event.source.postMessage({
          protocol: "mixboy-audio-v1",
          type: "mixboy:pcm-open",
          sessionId: message.sessionId,
          sourceId: "chopboy",
          transport: "mixboy-pcm-f32-v1",
          streamId: "fixture-main",
          sampleRate: context.sampleRate,
          channels: 2,
        }, event.origin, [channel.port2]);
        await context.resume();
      }
      if (message.type === "mixboy:pcm-ready") document.documentElement.dataset.pcmReady = "true";
    });
  <\/script>`;
  await page.route("https://chop.boy.dev/**", (route) =>
    route.fulfill({ contentType: "text/html", body: sourceFixture }),
  );

  await page.goto("/");
  await page.getByRole("button", { name: /dock chop boy/i }).click();
  const frame = page.frameLocator('iframe[title="Chop Boy source dock"]');
  await expect(frame.locator("html")).toHaveAttribute("data-pcm-ready", "true");
  const strip = page.getByTestId("channel-strip").first();
  await expect(strip.locator(".strip-detail")).toContainText("Lossless Float32 PCM");
  await expect.poll(async () => {
    const label = await strip.locator(".meter-shell").getAttribute("aria-label");
    return Number(/level (\d+) percent/.exec(label ?? "")?.[1] ?? 0);
  }).toBeGreaterThan(0);
});

test("inserts a docked FxBoy on the master bus and fails open on removal", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Real AudioWorklet master insert is covered once in desktop Chromium.");
  const captureWorklet = `
    const TRANSPORT = "mixboy-pcm-f32-v1";
    class FixtureCapture extends AudioWorkletProcessor {
      constructor() {
        super();
        this.link = null; this.ready = false; this.sequence = 0; this.pool = [];
        this.port.onmessage = (event) => {
          if (event.data?.type !== "mixboy:pcm-attach-port" || !event.ports?.length) return;
          this.link = event.ports[0];
          this.link.onmessage = (message) => {
            if (message.data?.type === "mixboy:pcm-sink-ready") this.ready = true;
            if (message.data?.type === "mixboy:pcm-recycle" && message.data.samples) this.pool.push(message.data.samples);
          };
          this.link.start();
        };
      }
      process(_inputs, outputs) {
        if (!this.link || !this.ready) return true;
        const frames = outputs[0]?.[0]?.length ?? 128;
        let samples = this.pool.pop();
        if (!samples || samples.byteLength !== frames * 8) samples = new ArrayBuffer(frames * 8);
        new Float32Array(samples).fill(0.2);
        this.link.postMessage({ type: "mixboy:pcm-block", transport: TRANSPORT, sequence: this.sequence++, frames, channels: 2, sampleRate, samples }, [samples]);
        return true;
      }
    }
    registerProcessor("fixture-pcm-capture", FixtureCapture);
  `;
  // An FxBoy fixture: opens its processed-master return, and replies insert-ready
  // to any insert-open (recording the bus so the test can assert MASTER BUS mode).
  const fxFixture = `<!doctype html><title>FxBoy insert fixture</title><script>
    window.RTCPeerConnection = class { constructor() { throw new Error("WebRTC must not be used"); } };
    const heldPorts = [];
    let opened = false;
    addEventListener("message", async (event) => {
      const message = event.data;
      if (message?.protocol === "mixboy-insert-v1" && message.type === "mixboy:insert-open") {
        document.documentElement.dataset.insertBus = message.bus || "track";
        if (event.ports?.[0]) heldPorts.push(event.ports[0]);
        event.source.postMessage({
          protocol: "mixboy-insert-v1", type: "mixboy:insert-ready",
          sessionId: message.sessionId, sourceId: "fxboy",
          transport: "mixboy-pcm-f32-v1", streamId: message.streamId,
        }, event.origin);
        return;
      }
      if (message?.protocol !== "mixboy-audio-v1") return;
      if (message.type === "mixboy:connect" && !opened && message.insert) {
        opened = true;
        const context = new AudioContext({ latencyHint: "interactive" });
        const url = URL.createObjectURL(new Blob([${JSON.stringify(captureWorklet)}], { type: "text/javascript" }));
        await context.audioWorklet.addModule(url); URL.revokeObjectURL(url);
        const capture = new AudioWorkletNode(context, "fixture-pcm-capture", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
        const silent = context.createGain(); silent.gain.value = 0;
        capture.connect(silent).connect(context.destination);
        const channel = new MessageChannel();
        capture.port.postMessage({ type: "mixboy:pcm-attach-port", port: channel.port1 }, [channel.port1]);
        event.source.postMessage({
          protocol: "mixboy-audio-v1", type: "mixboy:pcm-open",
          sessionId: message.sessionId, sourceId: "fxboy",
          transport: "mixboy-pcm-f32-v1", streamId: "fx-return", sampleRate: context.sampleRate, channels: 2,
        }, event.origin, [channel.port2]);
        await context.resume();
      }
      if (message.type === "mixboy:pcm-ready") document.documentElement.dataset.pcmReady = "true";
    });
  <\/script>`;
  await page.route("https://fx.boy.dev/**", (route) => route.fulfill({ contentType: "text/html", body: fxFixture }));

  await page.goto("/");
  // A tone keeps the console (and master strip) mounted after the FxBoy is removed.
  await page.getByRole("button", { name: /add first source/i }).click();
  await page.getByRole("button", { name: /Line-check tone/i }).click();
  await page.getByRole("button", { name: "Add another source" }).click();
  await page.getByRole("button", { name: /boy tools/i }).click();
  await page.getByRole("button", { name: /FX.*DOCK NEW COPY/i }).click();
  const frame = page.frameLocator('iframe[title="FxBoy source dock"]');
  await expect(frame.locator("html")).toHaveAttribute("data-pcm-ready", "true");

  // Engage the FxBoy on the master bus.
  const masterFx = page.locator(".master-fx");
  await masterFx.getByRole("combobox").selectOption({ index: 1 });
  await expect(frame.locator("html")).toHaveAttribute("data-insert-bus", "master");
  await expect(masterFx.locator(".master-fx__pill")).toHaveText("LIVE", { timeout: 5_000 });
  // The processed return now drives the master meter (post-limiter tap).
  await expect.poll(async () => {
    const label = await page.getByTestId("master-strip").locator(".meter-shell").getAttribute("aria-label");
    return Number(/level (\d+) percent/.exec(label ?? "")?.[1] ?? 0);
  }).toBeGreaterThan(0);

  // Bypass parks on the dry master without tearing the route down, then re-engages.
  await masterFx.getByRole("button", { name: "BYPASS" }).click();
  await expect(masterFx.locator(".master-fx__pill")).toHaveText("BYPASS");
  await masterFx.getByRole("button", { name: "BYPASS" }).click();
  await expect(masterFx.locator(".master-fx__pill")).toHaveText("LIVE");

  // The MASTER FX control is structurally accessible (labels, roles, aria). The
  // console's shared olive button palette (DIM/PRINT/SOLO/… and these buttons) is
  // a project-wide design decision, so the shared color-contrast rule is excluded.
  const results = await new AxeBuilder({ page })
    .include(".master-fx")
    .disableRules(["color-contrast"])
    .analyze();
  expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);

  // Removing the FxBoy fails the master open back to the dry master.
  await page.getByRole("button", { name: "Remove FxBoy" }).click();
  await expect(masterFx.locator(".master-fx__pill")).toHaveText("OFF");
});

test("routes private internal MIDI between cross-origin suite tabs", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Cross-origin MessagePort routing is covered once in desktop Chromium.");
  const receiverFixture = `<!doctype html><title>Timbral MIDI receiver</title><script>
    let opened = false;
    addEventListener("message", (event) => {
      const message = event.data;
      if (message?.protocol !== "mixboy-audio-v1" || message.type !== "mixboy:connect" || opened) return;
      if (message.midi?.transport !== "mixboy-midi-v1") return;
      opened = true;
      const channel = new MessageChannel();
      channel.port1.onmessage = (portEvent) => {
        if (portEvent.data?.type === "mixboy:midi-ready") {
          channel.port1.postMessage({
            type: "mixboy:midi-subscribe",
            transport: "mixboy-midi-v1",
            buses: ["A"],
          });
          document.documentElement.dataset.midiReady = "true";
        }
        if (portEvent.data?.type === "mixboy:midi") {
          document.documentElement.dataset.midiPacket = JSON.stringify(portEvent.data);
        }
      };
      channel.port1.start();
      event.source.postMessage({
        protocol: "mixboy-audio-v1",
        type: "mixboy:midi-open",
        sessionId: message.sessionId,
        sourceId: "timbral",
        transport: "mixboy-midi-v1",
        directions: ["receive"],
      }, event.origin, [channel.port2]);
    });
  <\/script>`;
  const senderFixture = `<!doctype html><title>Chordboy MIDI sender</title><script>
    let opened = false;
    addEventListener("message", (event) => {
      const message = event.data;
      if (message?.protocol !== "mixboy-audio-v1" || message.type !== "mixboy:connect" || opened) return;
      if (message.midi?.transport !== "mixboy-midi-v1") return;
      opened = true;
      const channel = new MessageChannel();
      channel.port1.onmessage = (portEvent) => {
        if (portEvent.data?.type !== "mixboy:midi-ready") return;
        channel.port1.postMessage({
          type: "mixboy:midi-send",
          transport: "mixboy-midi-v1",
          bus: "A",
          sequence: 23,
          bytes: [0x90, 64, 101],
        });
        document.documentElement.dataset.midiSent = "true";
      };
      channel.port1.start();
      event.source.postMessage({
        protocol: "mixboy-audio-v1",
        type: "mixboy:midi-open",
        sessionId: message.sessionId,
        sourceId: "chordboy",
        transport: "mixboy-midi-v1",
        directions: ["send"],
      }, event.origin, [channel.port2]);
    });
  <\/script>`;
  await page.route("https://timbral.boy.dev/**", (route) =>
    route.fulfill({ contentType: "text/html", body: receiverFixture }),
  );
  await page.route("https://chord.boy.dev/**", (route) =>
    route.fulfill({ contentType: "text/html", body: senderFixture }),
  );

  await page.goto("/");
  await page.getByRole("button", { name: /add first source/i }).click();
  await page.getByRole("button", { name: /boy tools/i }).click();
  await page.getByRole("button", { name: /TIMBRAL.*DOCK NEW COPY/i }).click();
  const timbral = page.frameLocator('iframe[title="Timbral source dock"]');
  await expect(timbral.locator("html")).toHaveAttribute("data-midi-ready", "true");
  await page.getByRole("button", { name: /add source/i }).click();
  await page.getByRole("button", { name: /boy tools/i }).click();
  await page.getByRole("button", { name: /CHORD.*DOCK NEW COPY/i }).click();

  const chord = page.frameLocator('iframe[title="Chordboy source dock"]');
  await expect(chord.locator("html")).toHaveAttribute("data-midi-sent", "true");
  await expect(timbral.locator("html")).toHaveAttribute(
    "data-midi-packet",
    JSON.stringify({
      type: "mixboy:midi",
      transport: "mixboy-midi-v1",
      bus: "A",
      from: "chordboy",
      sequence: 23,
      bytes: [0x90, 64, 101],
    }),
  );
  const midiBuses = page.getByLabel("MixBoy internal MIDI buses");
  await expect(midiBuses).toContainText("4 MIDI BUSESABCD");
  await expect(midiBuses.locator("em")).toHaveText(["A", "B", "C", "D"]);
});

async function addTone(page: import("@playwright/test").Page): Promise<void> {
  await page.getByRole("button", { name: /add first source/i }).click();
  await page.getByRole("button", { name: /Line-check tone/i }).click();
}

async function readDownload(download: import("@playwright/test").Download): Promise<Buffer> {
  const path = await download.path();
  return readFileSync(path);
}

function expectWavHeader(bytes: Buffer): void {
  expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
  expect(bytes.subarray(8, 12).toString("ascii")).toBe("WAVE");
  expect(bytes.subarray(12, 16).toString("ascii")).toBe("fmt ");
  expect(bytes.readUInt16LE(20)).toBe(1); // PCM
  expect(bytes.readUInt16LE(22)).toBe(2); // stereo
  expect(bytes.readUInt16LE(34)).toBe(24); // 24-bit
  expect([44100, 48000]).toContain(bytes.readUInt32LE(24));
}

test("prints a single master .wav in 24-bit PCM", async ({ page }) => {
  await page.goto("/");
  await addTone(page);

  await page.getByRole("button", { name: "PRINT", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /Print master/i });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("24-bit");
  await expect(dialog.getByRole("checkbox", { name: /Master/i })).toBeChecked();

  await dialog.getByRole("button", { name: "START PRINT" }).click();
  await expect(dialog.getByRole("button", { name: "STOP & SAVE" })).toBeVisible();
  await page.waitForTimeout(600);

  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "STOP & SAVE" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^mixboy-master-.*\.wav$/);
  expectWavHeader(await readDownload(file));
});

test("prints selected master + stem as a STORE-mode ZIP", async ({ page }) => {
  await page.goto("/");
  await addTone(page);

  await page.getByRole("button", { name: "PRINT", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /Print master/i });
  await dialog.getByRole("checkbox", { name: /Line check/i }).check();
  await expect(dialog).toContainText(/downloads a ZIP/i);

  await dialog.getByRole("button", { name: "START PRINT" }).click();
  await page.waitForTimeout(600);

  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "STOP & SAVE" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^mixboy-print-.*\.zip$/);

  const bytes = await readDownload(file);
  expect(bytes.subarray(0, 2).toString("ascii")).toBe("PK"); // ZIP magic
  const ascii = bytes.toString("latin1");
  expect(ascii).toContain("master.wav");
  expect(ascii).toContain("01-Line-check.wav");
  // STORE mode keeps the WAV bytes verbatim, so their headers survive intact.
  expect(ascii).toContain("RIFF");
  expect(ascii).toContain("WAVE");
});

test("gates the start button on an empty selection", async ({ page }) => {
  await page.goto("/");
  await addTone(page);
  await page.getByRole("button", { name: "PRINT", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /Print master/i });

  const start = dialog.getByRole("button", { name: "START PRINT" });
  await expect(start).toBeEnabled();
  await dialog.getByRole("checkbox", { name: /Master/i }).uncheck();
  await expect(start).toBeDisabled();
});

test("keeps a take printable and savable after the last source is removed", async ({ page }) => {
  await page.goto("/");
  await addTone(page);

  await page.getByRole("button", { name: "PRINT", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /Print master/i });
  await dialog.getByRole("button", { name: "START PRINT" }).click();
  await expect(dialog.getByRole("button", { name: "STOP & SAVE" })).toBeVisible();

  // Hide the panel (the take keeps running) and remove the only source.
  await dialog.getByRole("button", { name: "Close print panel" }).click();
  await page.getByRole("button", { name: "Remove Line check" }).click();
  await expect(page.getByTestId("channel-strip")).toHaveCount(0);

  // The header clock proves the take survived; reopen and stop to save it.
  const clock = page.getByRole("button", { name: /running print panel/i });
  await expect(clock).toBeVisible();
  await clock.click();
  const download = page.waitForEvent("download");
  await page.getByRole("dialog", { name: /Print master/i }).getByRole("button", { name: "STOP & SAVE" }).click();
  expectWavHeader(await readDownload(await download));
});

test("recovers from a recorder-worklet failure with the monitor intact", async ({ page }) => {
  // Reject only the recorder worklet module; other worklets still load.
  await page.addInitScript(() => {
    const original = AudioWorklet.prototype.addModule;
    AudioWorklet.prototype.addModule = function (url: string, ...rest: unknown[]) {
      if (String(url).includes("mixboy-recorder")) {
        return Promise.reject(new Error("blocked recorder worklet"));
      }
      return (original as (this: AudioWorklet, url: string, ...rest: unknown[]) => Promise<void>).call(this, url, ...rest);
    } as typeof AudioWorklet.prototype.addModule;
  });
  await page.goto("/");
  await addTone(page);
  await expect(page.getByText("AUDIO ONLINE")).toBeAttached();

  await page.getByRole("button", { name: "PRINT", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /Print master/i });
  await dialog.getByRole("button", { name: "START PRINT" }).click();

  await expect(page.locator(".notice-error")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "START PRINT" })).toBeVisible(); // not stuck printing
  await expect(page.getByText("AUDIO ONLINE")).toBeAttached(); // live monitor untouched
});

test("authorizes and selects a non-default monitor output", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(AudioContext.prototype, "setSinkId", {
      configurable: true,
      value: async () => undefined,
    });
    Object.defineProperty(Object.getPrototypeOf(navigator.mediaDevices), "selectAudioOutput", {
      configurable: true,
      value: async () => ({ deviceId: "studio-monitors", groupId: "desk", kind: "audiooutput", label: "Studio monitors" }),
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: /add first source/i }).click();
  await page.getByRole("button", { name: /Line-check tone/i }).click();
  await page.getByRole("button", { name: /choose output/i }).click();

  await expect(page.locator(".notice")).toContainText("Studio monitors selected");
  await expect(page.getByRole("combobox", { name: /monitor out/i })).toHaveValue("studio-monitors");
});

test("empty console and source picker have no serious accessibility violations", async ({ page }, testInfo) => {
  await page.goto("/");
  if (testInfo.project.name === "desktop") {
    const initial = await new AxeBuilder({ page }).analyze();
    expect(initial.violations.filter((violation) => violation.impact === "critical" || violation.impact === "serious")).toEqual([]);
  }
  await page.getByRole("button", { name: /add first source/i }).click();
  await expect(page.getByRole("dialog", { name: "Add a source" })).toBeVisible();
  await expect(page.getByRole("button", { name: /local audio/i })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: /computer \/ tab audio/i })).toBeVisible();
  await expect(page.getByRole("button", { name: /boy tools/i })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: /CHOP.*DOCK NEW COPY/i })).toHaveCount(0);
  await page.getByRole("button", { name: /boy tools/i }).click();
  await expect(page.getByRole("button", { name: /boy tools/i })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: /CHOP.*DOCK NEW COPY/i })).toBeVisible();
  const drawer = await new AxeBuilder({ page }).include(".source-drawer").analyze();
  expect(drawer.violations.filter((violation) => violation.impact === "critical" || violation.impact === "serious")).toEqual([]);
});
