import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { announceMemoryPassNotice } from "./memory-pass-notices";

function recordingTerminal(isInteractive: boolean) {
  const shown: string[] = [];
  return {
    shown,
    terminal: {
      isInteractive,
      info: (message: string) =>
        Effect.sync(() => {
          shown.push(`info: ${message}`);
        }),
      warn: (message: string) =>
        Effect.sync(() => {
          shown.push(`warn: ${message}`);
        }),
    },
  };
}

describe("announceMemoryPassNotice", () => {
  it("shows the wait notice in an interactive chat", () => {
    const { shown, terminal } = recordingTerminal(true);
    const stderr: string[] = [];

    Effect.runSync(
      announceMemoryPassNotice(terminal, { quiet: false }, (line) => stderr.push(line))(
        "waiting",
        "info",
      ),
    );

    expect(shown).toEqual(["info: waiting"]);
    expect(stderr).toEqual([]);
  });

  it("keeps the wait notice off a piped chat's stdout", () => {
    const { shown, terminal } = recordingTerminal(false);
    const stderr: string[] = [];

    Effect.runSync(
      announceMemoryPassNotice(terminal, { quiet: false }, (line) => stderr.push(line))(
        "waiting",
        "info",
      ),
    );

    expect(shown).toEqual([]);
    expect(stderr).toEqual(["waiting\n"]);
  });

  it("says nothing under --output quiet", () => {
    for (const isInteractive of [true, false]) {
      const { shown, terminal } = recordingTerminal(isInteractive);
      const stderr: string[] = [];
      const announce = announceMemoryPassNotice(terminal, { quiet: true }, (line) =>
        stderr.push(line),
      );

      Effect.runSync(announce("waiting", "info"));
      Effect.runSync(announce("stopped", "warning"));

      expect(shown).toEqual([]);
      expect(stderr).toEqual([]);
    }
  });

  it("sends warnings through the terminal's warning channel either way", () => {
    for (const isInteractive of [true, false]) {
      const { shown, terminal } = recordingTerminal(isInteractive);

      Effect.runSync(
        announceMemoryPassNotice(terminal, { quiet: false }, () => {})("stopped", "warning"),
      );

      expect(shown).toEqual(["warn: stopped"]);
    }
  });
});
