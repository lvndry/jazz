import { afterEach, describe, expect, test } from "bun:test";
import { partialFake } from "../../test-support/partial-fake";
import { applyTheme, getThemeName, initializeTheme, setTerminalBackground, THEME } from "../theme";
import { setSystemTheme } from "../themes/registry";
import type { OutputEntry } from "../types";
import { mountFullscreenApp, type FullscreenHandle } from "./attach";
import {
  guardOutput,
  installTerminalLifecycle,
  repaintAfterResize,
  detectTerminalColors,
  setTerminalBackgroundSequence,
  syncTerminalGround,
  type GroundRenderer,
  type PaletteSource,
  transcriptTextForForeignWrite,
  type GuardedStream,
  type LifecycleRenderer,
} from "./mount";

describe("mountFullscreenApp", () => {
  test("reports OpenTUI startup failure so the caller can mount its fallback", async () => {
    const originalWrite = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    let handle: FullscreenHandle | undefined;
    let failure: unknown;

    try {
      await new Promise<void>((resolve) => {
        handle = mountFullscreenApp({
          mount: () => Promise.reject(new Error("terminal setup failed")),
          onFailure: (error) => {
            failure = error;
            resolve();
          },
        });
      });
    } finally {
      handle?.release();
      process.stderr.write = originalWrite;
    }

    expect(failure).toEqual(new Error("terminal setup failed"));
  });

  test("does not mount a fallback after release", async () => {
    let fallbackCalled = false;
    let rejectMount: ((error: Error) => void) | undefined;
    const handle = mountFullscreenApp({
      mount: () =>
        new Promise((_, reject) => {
          rejectMount = reject;
        }),
      onFailure: () => {
        fallbackCalled = true;
      },
    });
    handle.release();
    rejectMount?.(new Error("late failure"));
    await Promise.resolve();
    expect(fallbackCalled).toBe(false);
  });
});

describe("installTerminalLifecycle", () => {
  function stubRuntime() {
    const listeners = new Map<string, () => void>();
    const kills: string[] = [];
    return {
      listeners,
      kills,
      runtime: {
        pid: 1,
        on: (event: string, listener: () => void) => listeners.set(event, listener),
        off: (event: string, listener: () => void) => {
          if (listeners.get(event) === listener) {
            listeners.delete(event);
          }
        },
        kill: (_pid: number, signal: string) => kills.push(signal),
      },
    };
  }

  function stubRenderer() {
    const calls = { destroy: 0, suspend: 0, resume: 0 };
    return {
      calls,
      renderer: partialFake<LifecycleRenderer>({
        get isDestroyed() {
          return calls.destroy > 0;
        },
        destroy: () => {
          calls.destroy += 1;
        },
        suspend: () => {
          calls.suspend += 1;
          return Promise.resolve();
        },
        resume: () => {
          calls.resume += 1;
          return Promise.resolve();
        },
        requestRender: () => {},
        resetTerminalBgColor: () => {},
      }),
    };
  }

  test("restores the terminal when the process exits without a signal", () => {
    const { listeners, runtime } = stubRuntime();
    const { calls, renderer } = stubRenderer();

    installTerminalLifecycle(renderer, runtime);
    listeners.get("exit")?.();

    // Without this the wizard's `process.exit(0)` would leave mouse reporting
    // on, and the shell would print every mouse move as `35;97;18M`.
    expect(calls.destroy).toBe(1);
  });

  test("re-applies the ground after the terminal is handed back from ^Z", async () => {
    const { listeners, runtime } = stubRuntime();
    const { calls, renderer } = stubRenderer();
    const order: string[] = [];
    const tracked = partialFake<LifecycleRenderer>({
      ...renderer,
      isDestroyed: false,
      resume: () => {
        calls.resume += 1;
        order.push("resume");
        return Promise.resolve();
      },
    });

    installTerminalLifecycle(tracked, runtime, () => order.push("ground"));
    listeners.get("SIGCONT")?.();
    await Bun.sleep(0);

    expect(order).toEqual(["resume", "ground"]);
  });

  test("releases once, and stops listening afterwards", () => {
    const { listeners, runtime } = stubRuntime();
    const { calls, renderer } = stubRenderer();

    const release = installTerminalLifecycle(renderer, runtime);
    const onExit = listeners.get("exit");
    release();
    release();
    onExit?.();

    expect(calls.destroy).toBe(1);
    expect(listeners.size).toBe(0);
  });

  test("hands the terminal back on suspend and re-enters on continue", async () => {
    const { listeners, kills, runtime } = stubRuntime();
    const { calls, renderer } = stubRenderer();

    installTerminalLifecycle(renderer, runtime);

    // Asserted before the handlers run: reading them with `get(...)?.()` and
    // checking for zero calls would pass just as well if the registrations were
    // dropped altogether, which is how job control could regress unnoticed.
    expect(listeners.has("SIGTSTP")).toBe(true);
    expect(listeners.has("SIGCONT")).toBe(true);

    listeners.get("SIGTSTP")?.();
    expect(calls.suspend).toBe(1);
    // The stop has to come after the terminal is handed back, or the shell
    // resumes into a screen the renderer still owns.
    expect(kills).toEqual([]);
    await Bun.sleep(0);
    expect(kills).toEqual(["SIGSTOP"]);

    listeners.get("SIGCONT")?.();
    expect(calls.resume).toBe(1);
  });

  test("stops the process once when suspend throws before returning its transition", async () => {
    const { listeners, kills, runtime } = stubRuntime();
    const { calls, renderer } = stubRenderer();
    const throwing = partialFake<LifecycleRenderer>({
      ...renderer,
      isDestroyed: false,
      suspend: () => {
        calls.suspend += 1;
        throw new Error("transition pending");
      },
    });

    installTerminalLifecycle(throwing, runtime);
    expect(() => listeners.get("SIGTSTP")?.()).not.toThrow();
    await Bun.sleep(0);

    expect(kills).toEqual(["SIGSTOP"]);
  });

  test("a second ^Z during a pending suspend leaves the stop to the first", async () => {
    const { listeners, kills, runtime } = stubRuntime();
    const { calls, renderer } = stubRenderer();
    let finishSuspend: (() => void) | undefined;
    const pending = partialFake<LifecycleRenderer>({
      ...renderer,
      isDestroyed: false,
      suspend: () => {
        calls.suspend += 1;
        return new Promise<void>((resolve) => {
          finishSuspend = resolve;
        });
      },
    });

    installTerminalLifecycle(pending, runtime);
    listeners.get("SIGTSTP")?.();
    listeners.get("SIGTSTP")?.();
    await Bun.sleep(0);
    expect(calls.suspend).toBe(1);
    expect(kills).toEqual([]);

    finishSuspend?.();
    await Bun.sleep(0);
    expect(kills).toEqual(["SIGSTOP"]);
  });

  test("a resume that throws before returning its transition does not escape the handler", async () => {
    const { listeners, runtime } = stubRuntime();
    const { renderer } = stubRenderer();
    const order: string[] = [];
    const throwing = partialFake<LifecycleRenderer>({
      ...renderer,
      isDestroyed: false,
      requestRender: () => order.push("render"),
      resume: () => {
        throw new Error("resume requires completed suspension");
      },
    });

    installTerminalLifecycle(throwing, runtime, () => order.push("ground"));
    expect(() => listeners.get("SIGCONT")?.()).not.toThrow();
    await Bun.sleep(0);

    expect(order).toEqual(["ground", "render"]);
  });

  test("cleans up listeners and the renderer when lifecycle acquisition fails", () => {
    const { listeners, runtime } = stubRuntime();
    const { calls, renderer } = stubRenderer();
    const failure = new Error("listener acquisition failed");
    const failingRuntime = {
      ...runtime,
      on(event: string, listener: () => void) {
        if (event === "SIGCONT") {
          throw failure;
        }
        runtime.on(event, listener);
      },
    };
    expect(() => installTerminalLifecycle(renderer, failingRuntime)).toThrow(failure);
    expect(listeners.size).toBe(0);
    expect(calls.destroy).toBe(1);
  });

  test("ignores job-control signals once released", () => {
    const { listeners, runtime } = stubRuntime();
    const { calls, renderer } = stubRenderer();

    const release = installTerminalLifecycle(renderer, runtime);
    const onSuspend = listeners.get("SIGTSTP");
    const onContinue = listeners.get("SIGCONT");
    expect(onSuspend).toBeDefined();
    expect(onContinue).toBeDefined();
    release();
    onSuspend?.();
    onContinue?.();

    expect(calls.suspend).toBe(0);
    expect(calls.resume).toBe(0);
  });

  test("ignores job-control signals when the renderer was destroyed elsewhere", () => {
    const { listeners, kills, runtime } = stubRuntime();
    const { calls, renderer } = stubRenderer();

    installTerminalLifecycle(renderer, runtime);

    // OpenTUI's own exit handler is just `destroy()`, and it does not exit the
    // process — so a first Ctrl+C leaves a destroyed renderer while jazz runs
    // its graceful shutdown, with `release` never called. `suspend()` and
    // `resume()` do not check `isDestroyed`, and `destroy()` leaves
    // `rendererPtr` dangling, so acting here would call into a freed renderer.
    renderer.destroy();

    listeners.get("SIGTSTP")?.();
    listeners.get("SIGCONT")?.();

    expect(calls.suspend).toBe(0);
    expect(calls.resume).toBe(0);
    expect(kills).toEqual([]);
  });
});

describe("transcriptTextForForeignWrite", () => {
  test("routes anything that would paint cells into the transcript", () => {
    expect(transcriptTextForForeignWrite("visit https://example.com\n")).toBe(
      "visit https://example.com",
    );
    // Styled text still paints — the desync does not care that it is pretty.
    expect(transcriptTextForForeignWrite("\u001b[32mdone\u001b[39m\n")).toBe("done");
  });

  test("omits control-only writes from transcript text", () => {
    expect(transcriptTextForForeignWrite("\u001b]0;jazz\u0007")).toBeNull();
    expect(transcriptTextForForeignWrite("\u001b[?2004h")).toBeNull();
    expect(transcriptTextForForeignWrite("\n")).toBeNull();
  });
});

function stubStream(): GuardedStream & { readonly written: string[] } {
  const written: string[] = [];
  return {
    written,
    write(chunk: unknown) {
      written.push(String(chunk));
      return true;
    },
  };
}

describe("guardOutput", () => {
  function setup(isDestroyed = false) {
    const out = stubStream();
    const err = stubStream();
    const entries: OutputEntry[] = [];
    const restore = guardOutput({ isDestroyed }, (entry) => entries.push(entry), { out, err });
    return { out, err, entries, restore };
  }

  test("takes text off the screen and puts it in the transcript", () => {
    const { out, err, entries, restore } = setup();

    out.write("this would desync the frame\n");
    err.write("AI SDK warning: something\n");
    restore();

    expect(out.written).toEqual([]);
    expect(err.written).toEqual([]);
    expect(entries.map((entry) => [entry.type, entry.message])).toEqual([
      ["log", "this would desync the frame"],
      ["warn", "AI SDK warning: something"],
    ]);
  });

  test("suppresses foreign controls while the renderer owns the terminal", () => {
    const { out, entries, restore } = setup();

    out.write("\u001b]0;jazz\u0007");
    restore();

    expect(out.written).toEqual([]);
    expect(entries).toEqual([]);
  });

  test("stands aside once the renderer is destroyed", () => {
    // OpenTUI's uncaughtException handler destroys the renderer before anything
    // prints, so the crash has to reach a terminal that can still show it.
    const { err, entries, restore } = setup(true);

    err.write("Error: it all fell over\n");
    restore();

    expect(err.written).toEqual(["Error: it all fell over\n"]);
    expect(entries).toEqual([]);
  });

  test("restores the original write", () => {
    const { out, entries, restore } = setup();
    restore();

    out.write("after\n");

    expect(out.written).toEqual(["after\n"]);
    expect(entries).toEqual([]);
  });
});

describe("repaintAfterResize", () => {
  function stubRepaintRenderer(forceFullRepaintRequested: unknown) {
    const listeners = new Set<() => void>();
    let renders = 0;
    return {
      forceFullRepaintRequested,
      get renders() {
        return renders;
      },
      resize: () => {
        for (const listener of [...listeners]) {
          listener();
        }
      },
      on: (_event: "resize", listener: () => void) => listeners.add(listener),
      off: (_event: "resize", listener: () => void) => listeners.delete(listener),
      requestRender: () => {
        renders += 1;
      },
    };
  }

  test("asks for a full repaint when the terminal changes size", () => {
    const renderer = stubRepaintRenderer(false);

    const stop = repaintAfterResize(renderer);
    renderer.resize();

    expect(renderer.forceFullRepaintRequested).toBe(true);
    expect(renderer.renders).toBe(1);

    stop();
    renderer.forceFullRepaintRequested = false;
    renderer.resize();
    expect(renderer.forceFullRepaintRequested).toBe(false);
    expect(renderer.renders).toBe(1);
  });

  test("fails explicitly if the pinned repaint contract changes", () => {
    const renderer = stubRepaintRenderer("not a flag any more");

    expect(() => repaintAfterResize(renderer)).toThrow("Unsupported OpenTUI repaint contract");

    expect(renderer.forceFullRepaintRequested).toBe("not a flag any more");
    expect(renderer.renders).toBe(0);
  });
});

describe("syncTerminalGround", () => {
  afterEach(() => {
    initializeTheme({});
  });

  const noRuntime = { on: () => undefined, off: () => undefined };

  function stubGroundRenderer() {
    const calls = {
      backgrounds: [] as string[],
      resets: 0,
      renders: 0,
      destroyed: false,
      forceFullRepaintRequested: false,
    };
    const members = {
      get isDestroyed() {
        return calls.destroyed;
      },
      get forceFullRepaintRequested() {
        return calls.forceFullRepaintRequested;
      },
      set forceFullRepaintRequested(value: boolean) {
        calls.forceFullRepaintRequested = value;
      },
      setBackgroundColor: (color: string) => {
        calls.backgrounds.push(color);
      },
      resetTerminalBgColor: () => {
        calls.resets += 1;
      },
      requestRender: () => {
        calls.renders += 1;
      },
    };
    const renderer = partialFake<GroundRenderer>(members);
    return { calls, renderer };
  }

  test("paints every cell and the terminal's own background in painted mode", () => {
    initializeTheme({ configured: "jazz:dark", canvas: "painted" });
    const { calls, renderer } = stubGroundRenderer();
    const writes: string[] = [];

    const ground = syncTerminalGround(renderer, (data) => writes.push(data), noRuntime);

    expect(calls.backgrounds).toEqual(["#0A0A0A"]);
    expect(writes).toEqual(["\x1b]11;#0A0A0A\x07"]);
    expect(calls.forceFullRepaintRequested).toBe(true);
    ground.stop();
  });

  test("leaves the terminal's background alone, and resets it, when inheriting", () => {
    initializeTheme({ configured: "jazz:dark" });
    const { calls, renderer } = stubGroundRenderer();
    const writes: string[] = [];

    const ground = syncTerminalGround(renderer, (data) => writes.push(data), noRuntime);

    expect(calls.backgrounds).toEqual(["transparent"]);
    expect(calls.resets).toBe(1);
    expect(writes).toEqual([]);
    ground.stop();
  });

  test("follows a live theme switch until stopped", () => {
    initializeTheme({ configured: "jazz:dark", canvas: "painted" });
    const { calls, renderer } = stubGroundRenderer();
    const writes: string[] = [];

    const ground = syncTerminalGround(renderer, (data) => writes.push(data), noRuntime);
    applyTheme("jazz:light");
    ground.stop();
    applyTheme("jazz:dark");

    expect(calls.backgrounds).toEqual(["#0A0A0A", "#FFFFFF"]);
    expect(writes).toEqual([
      setTerminalBackgroundSequence("#0A0A0A"),
      setTerminalBackgroundSequence("#FFFFFF"),
      "\x1b]111\x07",
    ]);
  });

  test("resets the terminal background synchronously when the process exits", () => {
    initializeTheme({ configured: "jazz:dark", canvas: "painted" });
    const { renderer } = stubGroundRenderer();
    const writes: string[] = [];
    const listeners = new Map<string, () => void>();
    const runtime = {
      on: (event: string, listener: () => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
    };

    syncTerminalGround(renderer, (data) => writes.push(data), runtime);
    listeners.get("exit")?.();

    expect(writes).toEqual(["\x1b]11;#0A0A0A\x07", "\x1b]111\x07"]);
  });

  test("sends no reset on exit when it never set a background", () => {
    initializeTheme({ configured: "jazz:dark" });
    const { renderer } = stubGroundRenderer();
    const writes: string[] = [];
    const listeners = new Map<string, () => void>();
    const runtime = {
      on: (event: string, listener: () => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
    };

    syncTerminalGround(renderer, (data) => writes.push(data), runtime);
    listeners.get("exit")?.();

    expect(writes).toEqual([]);
  });

  test("does nothing once the renderer is gone", () => {
    initializeTheme({ canvas: "painted" });
    const { calls, renderer } = stubGroundRenderer();
    calls.destroyed = true;

    syncTerminalGround(renderer, () => undefined, noRuntime).stop();

    expect(calls.backgrounds).toEqual([]);
  });

  test("detaches the theme and exit resources when its initial effect fails", () => {
    initializeTheme({ configured: "jazz:dark", canvas: "painted" });
    const { calls, renderer } = stubGroundRenderer();
    const listeners = new Set<() => void>();
    const runtime = {
      on: (_event: string, listener: () => void) => listeners.add(listener),
      off: (_event: string, listener: () => void) => listeners.delete(listener),
    };
    const failure = new Error("background writer failed");
    expect(() =>
      syncTerminalGround(
        renderer,
        () => {
          throw failure;
        },
        runtime,
      ),
    ).toThrow(failure);
    const painted = calls.backgrounds.length;
    applyTheme("jazz:light");
    expect(calls.backgrounds).toHaveLength(painted);
    expect(listeners.size).toBe(0);
  });

  test("released ground capabilities remain inert", () => {
    initializeTheme({ configured: "jazz:dark", canvas: "painted" });
    const { calls, renderer } = stubGroundRenderer();
    const writes: string[] = [];
    const ground = syncTerminalGround(renderer, (data) => writes.push(data), noRuntime);
    ground.stop();
    const before = [...writes];
    ground.stop();
    ground.apply();
    expect(writes).toEqual(before);
    expect(calls.backgrounds).toHaveLength(1);
  });
});

describe("detectTerminalColors", () => {
  afterEach(() => {
    setSystemTheme(null);
    setTerminalBackground(null);
    initializeTheme({});
  });

  test("builds the system theme from the terminal's answer", async () => {
    initializeTheme({});
    const palette = Array.from({ length: 16 }, () => null as string | null);
    palette[6] = "#2aa198";
    await detectTerminalColors(
      partialFake<PaletteSource>({
        getPalette: async () => ({
          palette,
          defaultForeground: "#839496",
          defaultBackground: "#002b36",
        }),
      }),
    );

    expect(getThemeName()).toBe("system");
    expect(THEME.primary).toBe("#2AA198");
    expect(THEME.canvas).toBe("#002B36");
  });

  test("keeps the current palette when the terminal never answers", async () => {
    initializeTheme({});
    const before = THEME.primary;
    await detectTerminalColors(
      partialFake<PaletteSource>({
        getPalette: async () => {
          throw new Error("timed out");
        },
      }),
    );

    expect(THEME.primary).toBe(before);
  });

  test("gives up at its own timeout when the renderer's query never settles", async () => {
    initializeTheme({});
    const before = THEME.primary;
    const startedAt = performance.now();
    await detectTerminalColors(
      partialFake<PaletteSource>({
        getPalette: () => new Promise(() => undefined),
      }),
      20,
    );

    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(THEME.primary).toBe(before);
  });
});
