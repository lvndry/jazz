import { describe, expect, it } from "bun:test";
import {
  missingNamedListEntry,
  namedListEntryOf,
  checkConfigWrite,
  type ConfigFile,
  formatConfigIssues,
  parseConfigFile,
  parseConfigInput,
  resolveConfigPath,
  validateEffectiveConfig,
} from "./config-schema";

const neverSecret = () => false;

describe("parseConfigFile", () => {
  it("keeps a valid file exactly as written", () => {
    const contents = {
      logging: { level: "debug" },
      llm: {
        streamIdleTimeoutMs: 600000,
        ollama: { base_url: "http://h:11434/api", keep_alive: "-1" },
        vllm: { base_url: "http://h:8000/v1", api_key: "local-key" },
        sglang: { base_url: "http://h:30000/v1", api_key: "local-key" },
        capabilityOverrides: {
          ollama: {
            "private-reasoner:latest": {
              reasoning: {
                kind: "toggle",
                transport: "ollama.chat.think",
                canDisableReasoning: true,
              },
              supportsTools: false,
            },
          },
          vllm: {
            "Qwen/Qwen3-8B": {
              reasoning: {
                kind: "effort",
                transport: "openai-compatible.chat.reasoning-effort",
                efforts: ["low", "medium", "high"],
                canDisableReasoning: true,
              },
            },
          },
          sglang: {
            "Qwen/Qwen3-8B": {
              reasoning: {
                kind: "effort",
                transport: "openai-compatible.chat.reasoning-effort",
                efforts: ["low", "medium", "high"],
                canDisableReasoning: true,
              },
            },
          },
        },
      },
      output: { collapseReasoning: false, streaming: { enabled: "auto", textBufferMs: 0 } },
      mcpServers: { github: { enabled: false, trusted: true } },
      maxRetries: 0,
      maxCostUSD: 0.2,
      maxTokens: 200000,
      maxDurationMs: 1800000,
      workspaceMaxTotalBytesPerAgent: 1048576,
      scheduler: { mode: "in-process" },
      context: { warnThresholdRatio: 0.7, compactThresholdRatio: 0.8 },
      telemetry: {
        otlp: {
          signals: ["traces", "logs", "metrics"],
          headers: { authorization: "Bearer x" },
          metricsEndpoint: "http://localhost:9090/api/v1/otlp/v1/metrics",
          maxQueuedBytes: 33_554_432,
          maxQueueAgeMs: 604_800_000,
          metricExportIntervalMs: 30_000,
        },
      },
      peers: [{ name: "sam", url: "https://sam.example", disclosure: "public" }],
      hosts: [
        {
          name: "nightbox",
          sshTarget: "nightbox",
          workspacePath: "/home/jazz/work",
          allowFileSecrets: true,
        },
      ],
      webhooks: [{ name: "deploy", agentId: "default", promptTemplate: "{{payload}}" }],
      daemon: { token: "file-fallback" },
    };

    const { config, issues } = parseConfigFile(contents);

    expect(issues).toEqual([]);
    expect(config).toEqual(contents as typeof config);
  });

  it("removes a mistyped value, keeps its siblings, and says what it wanted", () => {
    const { config, issues } = parseConfigFile({
      maxRetries: "5",
      output: { collapseReasoning: "false", mode: "raw" },
    });

    expect(config).toEqual({ output: { mode: "raw" } });
    expect(issues).toHaveLength(2);
    expect(issues).toContainEqual({
      kind: "invalid-value",
      path: "maxRetries",
      removed: "maxRetries",
      expected: "a whole number of 0 or more",
      actual: "5",
    });
    expect(issues).toContainEqual({
      kind: "invalid-value",
      path: "output.collapseReasoning",
      removed: "output.collapseReasoning",
      expected: "true or false",
      actual: "false",
    });
  });

  it("rejects command syntax and traversal in detach host configuration", () => {
    const parsed = parseConfigFile({
      hosts: [
        { name: "nightbox", sshTarget: "nightbox;evil", workspacePath: "/home/jazz/../root" },
      ],
    });
    expect(parsed.issues.length).toBeGreaterThan(0);
    expect(parsed.config.hosts).toEqual([]);
  });

  it("rejects nonpositive exporter queue and metric intervals", () => {
    const { config, issues } = parseConfigFile({
      telemetry: {
        otlp: {
          signals: ["metrics"],
          maxQueuedBytes: 0,
          maxQueueAgeMs: -1,
          metricExportIntervalMs: 0,
        },
      },
    });

    expect(config.telemetry?.otlp?.signals).toEqual(["metrics"]);
    expect(config.telemetry?.otlp?.maxQueuedBytes).toBeUndefined();
    expect(config.telemetry?.otlp?.maxQueueAgeMs).toBeUndefined();
    expect(config.telemetry?.otlp?.metricExportIntervalMs).toBeUndefined();
    expect(issues.map((issue) => issue.path)).toEqual([
      "telemetry.otlp.maxQueuedBytes",
      "telemetry.otlp.maxQueueAgeMs",
      "telemetry.otlp.metricExportIntervalMs",
    ]);
  });

  it("removes unknown keys at any depth, suggesting the setting a typo meant", () => {
    const { config, issues } = parseConfigFile({
      maxRetrys: 5,
      output: { colapseReasoning: false },
      theme: "dark",
    });

    expect(config).toEqual({ output: {} });
    expect(issues).toContainEqual({
      kind: "unknown-key",
      path: "maxRetrys",
      removed: "maxRetrys",
      suggestion: "maxRetries",
    });
    expect(issues).toContainEqual({
      kind: "unknown-key",
      path: "output.colapseReasoning",
      removed: "output.colapseReasoning",
      suggestion: "output.collapseReasoning",
    });
    expect(issues).toContainEqual({ kind: "unknown-key", path: "theme", removed: "theme" });
  });

  it("drops a broken list entry whole and keeps the valid ones", () => {
    const { config, issues } = parseConfigFile({
      webhooks: [
        { name: "a", agentId: "x", promptTemplate: "p" },
        { name: "b", agentId: "x" },
        { name: "c", agentId: "x", promptTemplate: "p", disclosure: "everything" },
        { name: "d", agentId: "x", promptTemplate: "p" },
      ],
    });

    expect(config.webhooks?.map((webhook) => webhook.name)).toEqual(["a", "d"]);
    expect(issues).toContainEqual({
      kind: "invalid-value",
      path: "webhooks[1].promptTemplate",
      removed: "webhooks[1]",
      expected: "text",
      actual: undefined,
    });
    expect(issues.map((issue) => issue.removed)).toContain("webhooks[2]");
  });

  it("drops a door whose name reads the same secret variable as an earlier one", () => {
    // `JAZZ_WEBHOOK_TOKEN_A_B` would otherwise authenticate both of these.
    const { config, issues } = parseConfigFile({
      webhooks: [
        { name: "a.b", agentId: "x", promptTemplate: "p" },
        { name: "A_b", agentId: "x", promptTemplate: "p" },
      ],
      peers: [{ name: "sam" }, { name: "Sam" }, { name: "sam-2" }],
    });

    expect(config.webhooks?.map((webhook) => webhook.name)).toEqual(["a.b"]);
    expect(config.peers?.map((peer) => peer.name)).toEqual(["sam", "sam-2"]);
    expect(issues).toContainEqual({
      kind: "invalid-value",
      path: "webhooks[1].name",
      removed: "webhooks[1]",
      expected: 'a name distinct from "a.b" once case and punctuation are ignored',
      actual: "A_b",
    });
    expect(issues.map((issue) => issue.removed)).toContain("peers[1]");
  });

  it("keeps a webhook's signature, delivery header and limits", () => {
    const webhook = {
      name: "gh",
      agentId: "x",
      promptTemplate: "p",
      signature: { format: "hmac-sha256" as const, header: "x-signature", prefix: "" },
      deliveryIdHeader: "x-request-id",
      budget: { maxTokens: 50_000, maxCostUSD: 0.5, maxDurationMs: 120_000 },
      maxConcurrentRuns: 2,
    };
    const { config, issues } = parseConfigFile({ webhooks: [webhook] });

    expect(issues).toEqual([]);
    expect(config.webhooks).toEqual([webhook]);
  });

  it("drops a webhook whose signature format it cannot verify", () => {
    const { config } = parseConfigFile({
      webhooks: [{ name: "gh", agentId: "x", promptTemplate: "p", signature: { format: "md5" } }],
    });

    expect(config.webhooks).toEqual([]);
  });

  it("reports a full server definition under mcpServers, which only holds overrides", () => {
    const { config, issues } = parseConfigFile({
      mcpServers: { github: { enabled: true, command: "npx" } },
    });

    expect(config).toEqual({ mcpServers: { github: { enabled: true } } });
    expect(issues).toEqual([
      {
        kind: "unknown-key",
        path: "mcpServers.github.command",
        removed: "mcpServers.github.command",
      },
    ]);
  });

  it("refuses values a reader would ignore or misuse", () => {
    const { issues } = parseConfigFile({
      maxRetries: -1,
      maxIterations: 2.5,
      maxCostUSD: 0,
      maxTokens: 0,
      llm: { streamIdleTimeoutMs: 0 },
      output: { streaming: { enabled: "sometimes" } },
      scheduler: { mode: "cron" },
    });

    const expectations = Object.fromEntries(
      issues.map((issue) => [issue.path, issue.kind === "invalid-value" && issue.expected]),
    );
    expect(expectations).toEqual({
      maxRetries: "a whole number of 0 or more",
      maxIterations: "a whole number of 0 or more, where 0 means unlimited",
      maxCostUSD: "a number greater than 0",
      maxTokens: "a whole number greater than 0",
      "llm.streamIdleTimeoutMs": "a whole number greater than 0",
      "output.streaming.enabled": "true, false, or auto",
      "scheduler.mode": "auto or in-process",
    });
  });

  it("accepts only closed, bounded capability overrides", () => {
    const { config, issues } = parseConfigFile({
      llm: {
        capabilityOverrides: {
          anthropic: {
            "claude-private": {
              reasoning: {
                kind: "manual",
                transport: "anthropic.messages.extended-thinking",
                minimumBudgetTokens: 1024,
                maximumBudgetTokens: 8192,
                efforts: ["low", "high"],
                canDisableReasoning: true,
              },
              supportsTools: true,
            },
          },
          llamacpp: {
            "Qwen3-32B": {
              reasoning: {
                kind: "budget",
                transport: "openai-compatible.chat.template-thinking-budget",
                minimumBudgetTokens: 256,
                maximumBudgetTokens: 32768,
                canDisableReasoning: true,
              },
            },
          },
          vllm: {
            "qwen3.8-27b": {
              reasoning: {
                kind: "budget",
                transport: "vllm.chat.thinking-token-budget",
                minimumBudgetTokens: 1,
                templateReasoningEfforts: ["low", "medium", "xhigh"],
                canDisableReasoning: true,
              },
            },
          },
        },
      },
    });

    expect(issues).toEqual([]);
    expect(config.llm?.capabilityOverrides?.anthropic?.["claude-private"]?.supportsTools).toBe(
      true,
    );
  });

  it("describes an invalid transport by the control kind the entry declares", () => {
    const { issues } = parseConfigFile({
      llm: {
        capabilityOverrides: {
          vllm: {
            model: {
              reasoning: {
                kind: "effort",
                transport: "bogus",
                efforts: ["high"],
                canDisableReasoning: true,
              },
            },
          },
        },
      },
    });

    expect(issues[0]).toMatchObject({
      path: "llm.capabilityOverrides.vllm.model.reasoning.transport",
      expected: "openai.responses.reasoning-effort or openai-compatible.chat.reasoning-effort",
      actual: "bogus",
    });
  });

  it("keeps a named companion as written", () => {
    const companions: ConfigFile["companions"] = {
      ocr: {
        provider: "vllm",
        model: "paddleocr-vl-1.6",
        base_url: "http://ocr.internal:8150/v1",
        accepts: ["image"],
        prompt: "OCR:",
      },
    };
    const { config, issues } = parseConfigFile({ companions });
    expect(issues).toEqual([]);
    expect(config).toEqual({ companions });
  });

  it("never lets two companions share an API key variable", () => {
    const { config, issues } = parseConfigFile({
      companions: {
        "foo-bar": { provider: "vllm", model: "a", base_url: "http://a.internal:8000/v1" },
        foo_bar: { provider: "vllm", model: "b", base_url: "http://b.internal:8000/v1" },
        "FOO-BAR": { provider: "vllm", model: "c", base_url: "http://c.internal:8000/v1" },
      },
    });
    expect(Object.keys(config.companions ?? {})).toEqual(["foo-bar"]);
    expect(issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining(["companions.foo_bar", "companions.FOO-BAR"]),
    );
  });

  it("refuses companion definitions a binding could not use", () => {
    const { config, issues } = parseConfigFile({
      companions: {
        "doc.ocr": { provider: "vllm", model: "paddleocr-vl-1.6" },
        unknown: { provider: "not-a-provider", model: "m" },
        relative: { provider: "vllm", model: "m", base_url: "ocr:8150" },
        leaky: { provider: "vllm", model: "m", base_url: "http://user:key@ocr:8150/v1" },
        deaf: { provider: "vllm", model: "m", accepts: ["smell"] },
        typo: { provider: "vllm", model: "m", promt: "OCR:" },
        good: { provider: "vllm", model: "m" },
      },
    });
    expect(Object.keys(config.companions ?? {}).sort()).toEqual([
      "deaf",
      "good",
      "leaky",
      "relative",
      "typo",
    ]);
    expect(config.companions?.["good"]).toEqual({ provider: "vllm", model: "m" });
    expect(config.companions?.["relative"]?.base_url).toBeUndefined();
    expect(config.companions?.["leaky"]?.base_url).toBeUndefined();
    expect(config.companions?.["deaf"]?.accepts).toBeUndefined();
    expect(issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        'companions."doc.ocr"',
        "companions.unknown.provider",
        "companions.relative.base_url",
        "companions.leaky.base_url",
        "companions.typo.promt",
      ]),
    );
  });

  it("rejects the old canDisable field name", () => {
    const { config, issues } = parseConfigFile({
      llm: {
        capabilityOverrides: {
          vllm: {
            model: {
              reasoning: {
                kind: "effort",
                transport: "openai-compatible.chat.reasoning-effort",
                efforts: ["high"],
                canDisable: true,
              },
            },
          },
        },
      },
    });

    expect(config).toEqual({ llm: { capabilityOverrides: { vllm: { model: {} } } } });
    expect(issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining(["llm.capabilityOverrides.vllm.model.reasoning.canDisable"]),
    );
  });

  it("rejects the retired vendor-named transports", () => {
    const { config, issues } = parseConfigFile({
      llm: {
        capabilityOverrides: {
          vllm: {
            model: {
              reasoning: {
                kind: "effort",
                transport: "vllm.chat.reasoning-effort",
                efforts: ["high"],
                canDisableReasoning: true,
              },
            },
          },
        },
      },
    });

    expect(config).toEqual({ llm: { capabilityOverrides: { vllm: { model: {} } } } });
    expect(issues.map((issue) => issue.path)).toContain(
      "llm.capabilityOverrides.vllm.model.reasoning.transport",
    );
  });

  it("strips unsafe or unsupported capability override controls", () => {
    const { config, issues } = parseConfigFile({
      llm: {
        capabilityOverrides: {
          openai: {
            gpt: {
              reasoning: {
                kind: "effort",
                transport: "arbitrary.request.body",
                efforts: ["high"],
                canDisableReasoning: true,
              },
            },
          },
          unknownProvider: {},
        },
      },
    });

    expect(config).toEqual({ llm: { capabilityOverrides: { openai: { gpt: {} } } } });
    expect(issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "llm.capabilityOverrides.openai.gpt.reasoning.transport",
        "llm.capabilityOverrides.unknownProvider",
      ]),
    );
  });

  it("rejects impossible capability budget bounds", () => {
    const { config, issues } = parseConfigFile({
      llm: {
        capabilityOverrides: {
          llamacpp: {
            qwen: {
              reasoning: {
                kind: "budget",
                transport: "openai-compatible.chat.template-thinking-budget",
                minimumBudgetTokens: 4096,
                maximumBudgetTokens: 1024,
                canDisableReasoning: true,
              },
            },
          },
        },
      },
    });

    expect(config).toEqual({
      llm: {
        capabilityOverrides: {
          llamacpp: {
            qwen: {
              reasoning: {
                kind: "budget",
                transport: "openai-compatible.chat.template-thinking-budget",
                minimumBudgetTokens: 4096,
                canDisableReasoning: true,
              },
            },
          },
        },
      },
    });
    expect(issues).toContainEqual(
      expect.objectContaining({
        path: "llm.capabilityOverrides.llamacpp.qwen.reasoning.maximumBudgetTokens",
      }),
    );
  });

  it("enforces context thresholds before readers can silently replace them", () => {
    const { issues } = parseConfigFile({
      context: { warnThresholdRatio: 0.9, compactThresholdRatio: 0.8 },
    });

    expect(issues).toContainEqual({
      kind: "invalid-value",
      path: "context.warnThresholdRatio",
      removed: "context.warnThresholdRatio",
      // 0.9 is inside warnThresholdRatio's own range, so the rule it broke is named instead.
      expected: "a number below compactThresholdRatio",
      actual: 0.9,
    });
    expect(parseConfigFile({ context: { compactThresholdRatio: 0.95 } }).issues[0]).toMatchObject({
      path: "context.compactThresholdRatio",
      expected: "a number greater than 0 and less than 0.95",
    });
  });

  it("replaces a section that is not an object with nothing", () => {
    const { config, issues } = parseConfigFile({ llm: "ollama", maxRetries: 2 });

    expect(config).toEqual({ maxRetries: 2 });
    expect(issues).toHaveLength(1);
  });

  it("never mutates the file contents it was given", () => {
    const contents = { maxRetries: "5", webhooks: [{ name: "b" }] };
    const snapshot = structuredClone(contents);

    parseConfigFile(contents);

    expect(contents).toEqual(snapshot);
  });
});

describe("config issue paths", () => {
  it("quote a key containing dots so the printed path can be pasted into config set", () => {
    const { issues } = parseConfigFile({
      llm: {
        capabilityOverrides: {
          nvidia: { "deepseek-ai/deepseek-v4.1-flash": { supportsTools: "yes" } },
        },
      },
    });

    expect(issues[0]?.path).toBe(
      'llm.capabilityOverrides.nvidia."deepseek-ai/deepseek-v4.1-flash".supportsTools',
    );
    expect(resolveConfigPath(issues[0]!.path)).toEqual({ known: true, structured: false });
  });
});

describe("formatConfigIssues", () => {
  it("says nothing when nothing was removed", () => {
    expect(formatConfigIssues("/c.json", [], neverSecret)).toBeUndefined();
  });

  it("names the file, each path, what it wanted and what it found", () => {
    const { issues } = parseConfigFile({ maxRetries: "5", maxRetrys: 1 });

    expect(formatConfigIssues("/home/u/.jazz/config.json", issues, neverSecret)).toBe(
      "jazz: invalid configuration in /home/u/.jazz/config.json (2 entries):\n" +
        '  maxRetries: expected a whole number of 0 or more, got "5"\n' +
        "  maxRetrys: not a setting — did you mean maxRetries?\n",
    );
  });

  it("requires one complete storage variant", () => {
    expect(parseConfigFile({ storage: { type: "file", path: "/data" } }).issues).toEqual([]);
    expect(parseConfigFile({ storage: { type: "database" } }).issues).toContainEqual({
      kind: "invalid-value",
      path: "storage.connectionString",
      removed: "storage",
      expected: "text",
      actual: undefined,
    });
  });

  it("never echoes a value found at a secret path", () => {
    const { issues } = parseConfigFile({ llm: { openai: { api_key: 123456789 } } });

    const message = formatConfigIssues("/c.json", issues, (path) => path.endsWith("api_key"));

    expect(message).toContain("llm.openai.api_key: expected text, got a number");
    expect(message).not.toContain("123456789");
  });
});

describe("validateEffectiveConfig", () => {
  it("catches an invalid threshold order that may come from two different files", () => {
    expect(
      validateEffectiveConfig({
        context: { warnThresholdRatio: 0.7, compactThresholdRatio: 0.6 },
      }),
    ).toEqual([
      {
        kind: "invalid-value",
        path: "context.warnThresholdRatio",
        removed: "context.warnThresholdRatio",
        expected: "a number below context.compactThresholdRatio",
        actual: 0.7,
      },
    ]);
  });
});

describe("resolveConfigPath", () => {
  it("tells single values from sections", () => {
    expect(resolveConfigPath("maxRetries")).toEqual({ known: true, structured: false });
    expect(resolveConfigPath("output")).toEqual({ known: true, structured: true });
    expect(resolveConfigPath("mcpServers.any-server.enabled")).toEqual({
      known: true,
      structured: false,
    });
  });

  it("addresses a key containing dots through a quoted segment", () => {
    expect(
      resolveConfigPath(
        'llm.capabilityOverrides.nvidia."deepseek-ai/deepseek-v4.1-flash".supportsTools',
      ),
    ).toEqual({ known: true, structured: false });
    expect(
      parseConfigInput(
        'llm.capabilityOverrides.nvidia."deepseek-ai/deepseek-v4.1-flash".supportsTools',
        "true",
      ),
    ).toEqual({ ok: true, value: true });
    expect(resolveConfigPath('llm.capabilityOverrides.nvidia."unterminated')).toEqual({
      known: false,
    });
  });

  it("suggests the nearest real path for a typo, including deeper segments", () => {
    expect(resolveConfigPath("maxRetrys")).toEqual({ known: false, suggestion: "maxRetries" });
    expect(resolveConfigPath("ouput.mode")).toEqual({ known: false, suggestion: "output.mode" });
  });

  it("does not guess when nothing is close, and does not address list entries", () => {
    expect(resolveConfigPath("defaultModel")).toEqual({ known: false });
    expect(resolveConfigPath("webhooks.0.name")).toEqual({ known: false });
    expect(resolveConfigPath("output..mode")).toEqual({ known: false });
    expect(resolveConfigPath("mcpServers.__proto__.enabled")).toEqual({ known: false });
  });
});

describe("parseConfigInput", () => {
  it("reads numeric settings as numbers", () => {
    expect(parseConfigInput("llm.streamIdleTimeoutMs", "600000")).toEqual({
      ok: true,
      value: 600000,
    });
    expect(parseConfigInput("maxRetries", " 5 ")).toEqual({ ok: true, value: 5 });
    expect(parseConfigInput("maxCostUSD", "2.50")).toEqual({ ok: true, value: 2.5 });
    expect(parseConfigInput("maxRetries", "0")).toEqual({ ok: true, value: 0 });
  });

  it("reads boolean settings from the literals people type", () => {
    for (const raw of ["true", "TRUE", "yes", "on", "1"]) {
      expect(parseConfigInput("output.collapseReasoning", raw)).toEqual({ ok: true, value: true });
    }
    for (const raw of ["false", "False", "no", "off", "0"]) {
      expect(parseConfigInput("output.collapseReasoning", raw)).toEqual({ ok: true, value: false });
    }
  });

  it("reads a list of scalars from comma-separated text", () => {
    expect(parseConfigInput("web_search.providers", "brave, exa")).toEqual({
      ok: true,
      value: ["brave", "exa"],
    });
    expect(parseConfigInput("web_search.providers", "")).toEqual({ ok: true, value: [] });
    expect(parseConfigInput("web_search.providers", "brave,google")).toMatchObject({
      ok: false,
      reason: "invalid",
      kind: "list",
    });
  });

  it("still refuses a list of objects as a single value", () => {
    expect(parseConfigInput("peers", "x")).toEqual({ ok: false, reason: "structured" });
  });

  it("keeps text settings exactly as typed", () => {
    expect(parseConfigInput("llm.ollama.keep_alive", "-1")).toEqual({ ok: true, value: "-1" });
    expect(parseConfigInput("llm.openai.api_key", " sk-abc ")).toEqual({
      ok: true,
      value: " sk-abc ",
    });
  });

  it("reads choices, tolerating case", () => {
    expect(parseConfigInput("output.streaming.enabled", "auto")).toEqual({
      ok: true,
      value: "auto",
    });
    expect(parseConfigInput("output.streaming.enabled", "off")).toEqual({ ok: true, value: false });
    expect(parseConfigInput("scheduler.mode", "In-Process")).toEqual({
      ok: true,
      value: "in-process",
    });
  });

  it("refuses what the setting cannot hold, naming what it can", () => {
    expect(parseConfigInput("maxRetries", "2.5")).toEqual({
      ok: false,
      reason: "invalid",
      expected: "a whole number of 0 or more",
      kind: "whole-number",
    });
    expect(parseConfigInput("llm.streamIdleTimeoutMs", "600000ms")).toMatchObject({
      ok: false,
      kind: "whole-number",
    });
    expect(parseConfigInput("maxRetries", "Infinity").ok).toBe(false);
    expect(parseConfigInput("notifications.enabled", "maybe")).toMatchObject({
      ok: false,
      expected: "true or false",
      kind: "boolean",
    });
    expect(parseConfigInput("scheduler.mode", "cron")).toMatchObject({
      ok: false,
      expected: "auto or in-process",
      kind: "choice",
    });
  });

  it("reads notifications.terminal as one of its sequences or off", () => {
    expect(parseConfigInput("notifications.terminal", "OSC777")).toEqual({
      ok: true,
      value: "osc777",
    });
    expect(parseConfigInput("notifications.terminal", "off")).toEqual({ ok: true, value: "off" });
    expect(parseConfigInput("notifications.terminal", "osc8")).toMatchObject({
      ok: false,
      expected: "auto, osc99, osc777, osc9, or off",
      kind: "choice",
    });
  });

  it("names a numeric setting's expected value in words", () => {
    expect(parseConfigInput("daemon.dailyCostUSD", "-1")).toMatchObject({
      ok: false,
      expected: "a number greater than 0",
    });
  });

  it("refuses sections and unknown paths", () => {
    expect(parseConfigInput("output", "hybrid")).toEqual({ ok: false, reason: "structured" });
    expect(parseConfigInput("maxRetrys", "5")).toEqual({
      ok: false,
      reason: "unknown-key",
      suggestion: "maxRetries",
    });
  });
});

describe("checkConfigWrite", () => {
  it("accepts what the wizard, the MCP commands and the peer invites write", () => {
    expect(checkConfigWrite("output.mode", "raw")).toEqual({ ok: true });
    expect(checkConfigWrite("output.colorProfile", undefined)).toEqual({ ok: true });
    expect(checkConfigWrite("mcpServers.github", { enabled: true, trusted: false })).toEqual({
      ok: true,
    });
    expect(checkConfigWrite("autoApprovedCommands", ["git status"])).toEqual({ ok: true });
    expect(checkConfigWrite("peers", [{ name: "sam", disclosure: "public" }])).toEqual({
      ok: true,
    });
  });

  it("names the path and what it expected when the value does not fit", () => {
    expect(checkConfigWrite("maxRetries", "5")).toEqual({
      ok: false,
      problem: "maxRetries expected a whole number of 0 or more",
    });
    expect(checkConfigWrite("peers", [{ name: "sam", disclosure: "all" }])).toEqual({
      ok: false,
      problem: "peers[0].disclosure expected none, public, internal, or private",
    });
    expect(checkConfigWrite("mcpServers.github", { command: "npx" })).toEqual({
      ok: false,
      problem: 'mcpServers.github expected no key named "command"',
    });
  });

  it("accepts private hosts as hostnames, wildcards, addresses and CIDR blocks", () => {
    expect(
      checkConfigWrite("network.allowPrivateHosts", [
        "homeassistant.local",
        "*.lan",
        "192.168.1.10",
        "10.0.0.0/8",
        "::1",
      ]),
    ).toEqual({ ok: true });
  });

  it("refuses a private host that is a URL, and more than 64 of them", () => {
    expect(checkConfigWrite("network.allowPrivateHosts", ["http://nas.lan"]).ok).toBe(false);
    const entries = Array.from({ length: 65 }, (_unused, index) => `host-${String(index)}.lan`);
    expect(checkConfigWrite("network.allowPrivateHosts", entries).ok).toBe(false);
    expect(checkConfigWrite("network", { allowPrivate: ["nas.lan"] }).ok).toBe(false);
  });

  it("accepts a browser endpoint as an http(s) or ws(s) DevTools URL", () => {
    for (const endpoint of [
      "http://127.0.0.1:9222",
      "https://browser.example.com",
      "ws://127.0.0.1:9222/devtools/browser/abc",
      "wss://browser.example.com/devtools",
    ]) {
      expect(checkConfigWrite("browser.endpoint", endpoint)).toEqual({ ok: true });
    }
  });

  it("refuses a browser endpoint that is not an http(s) or ws(s) URL", () => {
    for (const endpoint of ["file:///tmp/chrome", "127.0.0.1:9222", "ftp://host", 9222]) {
      expect(checkConfigWrite("browser.endpoint", endpoint).ok).toBe(false);
    }
  });

  it("refuses a path that is not a setting", () => {
    expect(checkConfigWrite("wizard.lastUsedAgentId", "a")).toEqual({
      ok: false,
      problem: '"wizard.lastUsedAgentId" is not a setting',
    });
  });

  it("accepts a whole mcpServers entry whose name contains dots", () => {
    expect(checkConfigWrite("mcpServers.com.example.mcp", { enabled: true })).toEqual({ ok: true });
    expect(checkConfigWrite("mcpServers.my.server", { enabled: true, trusted: false })).toEqual({
      ok: true,
    });
  });

  it("still reports a bad field under a dotted server name", () => {
    expect(checkConfigWrite("mcpServers.my.server", { command: "npx" })).toEqual({
      ok: false,
      problem: 'mcpServers."my.server" expected no key named "command"',
    });
    expect(checkConfigWrite("mcpServers.my.server", { enabled: "yes" })).toEqual({
      ok: false,
      problem: 'mcpServers."my.server".enabled expected true or false',
    });
  });

  it("refuses a server name that would poison the prototype chain", () => {
    expect(checkConfigWrite("mcpServers.__proto__", { enabled: true })).toEqual({
      ok: false,
      problem: '"mcpServers.__proto__" is not a setting',
    });
  });
});

describe("namedListEntryOf", () => {
  it("names the list entry a path goes through, from the schema", () => {
    expect(namedListEntryOf("notify.targets.phone.botToken")).toEqual({
      listPath: ["notify", "targets"],
      entryName: "phone",
    });
    expect(namedListEntryOf("webhooks.mira.token")).toEqual({
      listPath: ["webhooks"],
      entryName: "mira",
    });
    expect(namedListEntryOf("peers.sam.token")).toEqual({ listPath: ["peers"], entryName: "sam" });
  });

  it("is undefined for a path through no list", () => {
    expect(namedListEntryOf("llm.openai.api_key")).toBeUndefined();
    expect(namedListEntryOf("notify.targets")).toBeUndefined();
  });
});

describe("missingNamedListEntry", () => {
  it("reports an entry the config does not have, whether or not the list exists", () => {
    expect(missingNamedListEntry({}, "notify.targets.phone.botToken")).toEqual({
      listPath: ["notify", "targets"],
      entryName: "phone",
    });
    expect(
      missingNamedListEntry(
        { notify: { targets: [{ name: "desk", kind: "desktop" }] } },
        "notify.targets.phone.botToken",
      ),
    ).toBeDefined();
  });

  it("is undefined when the entry exists or the path goes through no list", () => {
    expect(
      missingNamedListEntry(
        { notify: { targets: [{ name: "phone", kind: "telegram", chatId: "1" }] } },
        "notify.targets.phone.botToken",
      ),
    ).toBeUndefined();
    expect(missingNamedListEntry({}, "llm.openai.api_key")).toBeUndefined();
  });
});
