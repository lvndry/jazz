import type { AppConfig } from "@jazz/core/types/config";
import { describe, expect, it } from "bun:test";
import { settingsMenuOptions } from "./settings-wizard";

function config(overrides: Partial<AppConfig>): AppConfig {
  return { logging: { level: "info", format: "plain" }, ...overrides } as AppConfig;
}

function hintOf(
  options: ReturnType<typeof settingsMenuOptions>,
  value: string,
): string | undefined {
  return options.find((option) => option.value === value)?.hint;
}

describe("settingsMenuOptions", () => {
  it("shows each setting's current value beside it", () => {
    const options = settingsMenuOptions(
      config({
        llm: { openai: { api_key: "sk-test" } } as NonNullable<AppConfig["llm"]>,
        notifications: { enabled: true },
        daemon: { goals: { dailyCostUSD: 20 } },
        ui: { theme: "jazz:light" },
        logging: { level: "warn", format: "plain" },
        chat: { defaultApprovalMode: "yolo" },
      }),
    );
    expect(hintOf(options, "approval-mode")).toBe("new chats start in yolo");
    expect(hintOf(options, "llm-providers")).toBe("1 ready");
    expect(hintOf(options, "notifications")).toBe("on");
    expect(hintOf(options, "spend-limits")).toBe("$20 / day");
    expect(hintOf(options, "output-display")).toBe("jazz:light");
    expect(hintOf(options, "logging")).toBe("warn");
    expect(options.at(-1)).toEqual({ label: "Back", value: "back" });
    expect(hintOf(options, "private-hosts")).toBe("none allowed");
    expect(hintOf(options, "http-approval")).toBe("allow all");
  });

  it("shows the mode the last chat used over the configured default", () => {
    const options = settingsMenuOptions(config({ chat: { defaultApprovalMode: "yolo" } }), "safe");
    expect(hintOf(options, "approval-mode")).toBe("new chats start in safe");
  });

  it("distinguishes unrestricted HTTP requests from an enabled URL list", () => {
    expect(
      hintOf(settingsMenuOptions(config({ network: { httpApproval: "allow" } })), "http-approval"),
    ).toBe("allow all");
    expect(
      hintOf(settingsMenuOptions(config({ network: { httpApproval: [] } })), "http-approval"),
    ).toBe("0 URL grants");
    expect(
      hintOf(
        settingsMenuOptions(config({ network: { httpApproval: ["https://api.example.com/*"] } })),
        "http-approval",
      ),
    ).toBe("1 URL grants");
  });

  it("says plainly when nothing is set up yet", () => {
    const previous = { ...process.env };
    for (const name of Object.keys(process.env)) {
      if (name.endsWith("_API_KEY")) {
        delete process.env[name];
      }
    }
    try {
      const options = settingsMenuOptions(config({}));
      expect(hintOf(options, "llm-providers")).toBe("none has a key yet");
      expect(hintOf(options, "web-search")).toBe("no key saved");
      expect(hintOf(options, "notifications")).toBe("not set up");
      expect(hintOf(options, "spend-limits")).toBe("no limit");
      expect(hintOf(options, "approval-mode")).toBe("new chats start in safe");
    } finally {
      Object.assign(process.env, previous);
    }
  });
});
