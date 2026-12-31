/**
 * The schema of a Jazz config file — `~/.jazz/config.json`, or a project's `./.jazz/config.json` —
 * and the three boundaries that check values against it.
 *
 * `AppConfig` is the merged, defaulted runtime view. A single file differs from it in three ways:
 * every field is optional, because a file is a partial override; `mcpServers` holds only the
 * `enabled`/`trusted` overrides Jazz owns, because full server definitions live in
 * `.agents/mcp.json`; and `daemon.token` may appear, the one secret whose no-keyring fallback
 * lands in this file, in a field of the `daemon` section `AppConfig` does not model.
 *
 * - `parseConfigFile` checks a file as loaded and returns every problem alongside the largest
 *   valid subset. The adapter decides whether this is an initial load, which must fail closed, or
 *   a live reload, which keeps serving the last-known-good configuration.
 * - `parseConfigInput` turns one `jazz config set` argument, which is always a string, into the
 *   type its path declares — or says why it cannot.
 * - `checkConfigWrite` checks a value an internal caller hands `AgentConfigService.set`.
 *
 * Every section's shape is declared `satisfies SchemaShape<...>` against its interface, and every
 * closed string union goes through `exhaustiveEnum`. Adding a field or a union member to the types
 * without adding it here, or giving it a different type, is therefore a compile error rather than
 * a setting that silently never loads.
 */

import { z } from "zod";
import { AVAILABLE_PROVIDERS } from "@/core/constants/models";
import type { MCPServerConfig } from "@/core/interfaces/mcp-server";
import { TERMINAL_NOTIFICATION_SETTINGS } from "@/core/notify/terminal-notification";
import type { WriteConfinementMode } from "@/core/sandbox/write-policy";
import type { AttachmentKind } from "@/core/types/attachment";
import type {
  AnthropicProviderConfig,
  ChatApprovalMode,
  ChatConfig,
  ShellConfig,
  ChatGPTProviderConfig,
  ClaudeCodeProviderConfig,
  AppConfig,
  ContextConfig,
  CostCaps,
  DaemonConfig,
  LLMConfig,
  LLMProviderConfig,
  NamedCompanionConfig,
  LlamaCppProviderConfig,
  HistoryConfig,
  LoggingConfig,
  MCPServerOverride,
  NotificationsConfig,
  TerminalNotificationSetting,
  OllamaProviderConfig,
  OpenRouterProviderConfig,
  SglangProviderConfig,
  OtlpTelemetryConfig,
  SchedulerConfig,
  SchedulerMode,
  StorageConfig,
  TelemetryConfig,
  UiCanvasMode,
  UiConfig,
  VllmProviderConfig,
  WebSearchConfig,
  NetworkConfig,
  BrowserConfig,
} from "@/core/types/config";
import { OPENROUTER_PROVIDER_SORTS, WEB_SEARCH_PROVIDERS } from "@/core/types/config";
import { DISCLOSURE_TIERS } from "@/core/types/disclosure-tier";
import type { HostProfile } from "@/core/types/host";
import {
  CAPABILITY_REASONING_EFFORTS,
  type ModelCapabilityOverride,
  type ReasoningControlSurface,
} from "@/core/types/model-capabilities";
import {
  type DesktopNotifyTarget,
  type DiscordNotifyTarget,
  NOTIFY_SUBSCRIBABLE_EVENTS,
  NOTIFY_TARGET_NAME_PATTERN,
  type NotifyConfig,
  type NtfyNotifyTarget,
  type TelegramNotifyTarget,
  type WebhookNotifyTarget,
} from "@/core/types/notify";
import type { ColorProfile, OutputConfig, OutputMode } from "@/core/types/output";
import type { PeerConfig } from "@/core/types/peer";
import type { DoorLimits, RunBudget } from "@/core/types/remote-door";
import type { StreamingConfig } from "@/core/types/streaming";
import type {
  WebhookConfig,
  WebhookConversationMode,
  WebhookSignature,
  WebhookSignatureFormat,
} from "@/core/types/webhook";
import { joinConfigPath, splitConfigPath } from "@/core/utils/config-path";
import { describeHttpUrlPatternError, MAX_HTTP_URL_PATTERNS } from "@/core/utils/http-approval";
import { isRecord } from "@/core/utils/is-record";
import { isCompanionName } from "@/core/utils/named-companions";
import {
  describePrivateHostEntryError,
  MAX_PRIVATE_HOST_ENTRIES,
} from "@/core/utils/private-network";
import { secretEnvVarSuffix } from "@/core/utils/secret-env-var";
import { closestMatch } from "@/core/utils/string";

/**
 * `T` with every property optional, all the way down. A file is a partial override, so this is what
 * one may hold; fields are `.exactOptional()` so the parsed result assigns straight into `AppConfig`
 * under `exactOptionalPropertyTypes`.
 */
type FileShape<T> = T extends readonly (infer Element)[]
  ? readonly FileShape<Element>[]
  : T extends object
    ? { readonly [K in keyof T]?: FileShape<Exclude<T[K], undefined>> }
    : T;

/** One zod schema per key of `T`, each producing that key's value — no key missing, none extra. */
type SchemaShape<T> = {
  readonly [K in keyof T]-?: z.ZodType<FileShape<Exclude<T[K], undefined>> | undefined>;
};

/** Everything one config file may hold. The file comment explains how it differs from `AppConfig`. */
export interface ConfigFileContents extends Omit<AppConfig, "storage" | "mcpServers"> {
  readonly storage?: StorageConfig;
  readonly mcpServers?: Readonly<Record<string, MCPServerOverride>>;
  readonly daemon?: DaemonConfig & { readonly token?: string };
}

/**
 * `z.enum` over a string union that refuses, at compile time, a list leaving a member out: the
 * missing members become a required second argument, so the call fails to type-check and names them.
 */
function exhaustiveEnum<T extends string>() {
  return <const V extends readonly [T, ...T[]]>(
    values: V,
    ..._missing: [Exclude<T, V[number]>] extends [never] ? [] : [missing: Exclude<T, V[number]>]
  ) => z.enum(values);
}

const text = z.string();
const flag = z.boolean();
const expectedDescriptions = new WeakMap<z.ZodType, string>();
const unsafePathSegments: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const safeRecordKey = z.string().refine((key) => !unsafePathSegments.has(key), {
  message: "reserved object key",
});
const nonEmptySafeRecordKey = safeRecordKey.min(1);

function described<T extends z.ZodType>(schema: T, expected: string): T {
  expectedDescriptions.set(schema, expected);
  return schema;
}

const wholeNumber = described(z.int().nonnegative(), "a whole number of 0 or more");
const iterationCap = described(
  z.int().nonnegative(),
  "a whole number of 0 or more, where 0 means unlimited",
);
const positiveWholeNumber = described(z.int().positive(), "a whole number greater than 0");
const names = z.array(z.string());

const storageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("file"), path: text }),
  z.strictObject({ type: z.literal("database"), connectionString: text }),
]);

const loggingShape = {
  level: exhaustiveEnum<LoggingConfig["level"]>()([
    "debug",
    "info",
    "warn",
    "error",
  ]).exactOptional(),
  format: exhaustiveEnum<LoggingConfig["format"]>()(["json", "plain"]).exactOptional(),
  retentionDays: positiveWholeNumber.exactOptional(),
  maxTotalSizeMB: positiveWholeNumber.exactOptional(),
} satisfies SchemaShape<LoggingConfig>;

const historyShape = {
  maxConversationsPerAgent: positiveWholeNumber.exactOptional(),
  toolResultRetentionDays: wholeNumber.exactOptional(),
} satisfies SchemaShape<HistoryConfig>;

const apiKeyOnly = z
  .strictObject({ api_key: text.exactOptional() } satisfies SchemaShape<LLMProviderConfig>)
  .exactOptional();

const capabilityReasoningEfforts = z.array(z.enum(CAPABILITY_REASONING_EFFORTS)).min(1);

const unsupportedReasoningSchema = z.strictObject({ kind: z.literal("unsupported") });

const toggleReasoningSchema = z.strictObject({
  kind: z.literal("toggle"),
  transport: z.enum(["ollama.chat.think", "openai-compatible.chat.template-enable-thinking"]),
  canDisableReasoning: flag,
});

const effortReasoningSchema = z.strictObject({
  kind: z.literal("effort"),
  transport: z.enum([
    "openai.responses.reasoning-effort",
    "openai-compatible.chat.reasoning-effort",
  ]),
  efforts: capabilityReasoningEfforts,
  canDisableReasoning: flag,
});

const manualReasoningSchema = z
  .strictObject({
    kind: z.literal("manual"),
    transport: z.literal("anthropic.messages.extended-thinking"),
    minimumBudgetTokens: positiveWholeNumber,
    maximumBudgetTokens: positiveWholeNumber.exactOptional(),
    efforts: capabilityReasoningEfforts.exactOptional(),
    canDisableReasoning: flag,
  })
  .superRefine((value, refinement) => {
    if (
      value.maximumBudgetTokens !== undefined &&
      value.maximumBudgetTokens < value.minimumBudgetTokens
    ) {
      refinement.addIssue({
        code: "custom",
        path: ["maximumBudgetTokens"],
        message: "must be greater than or equal to minimumBudgetTokens",
      });
    }
  });

const adaptiveReasoningSchema = z.strictObject({
  kind: z.literal("adaptive"),
  transport: z.literal("anthropic.messages.adaptive-thinking"),
  efforts: capabilityReasoningEfforts,
  canDisableReasoning: flag,
});

const budgetReasoningSchema = z
  .strictObject({
    kind: z.literal("budget"),
    transport: z.enum([
      "openai-compatible.chat.template-thinking-budget",
      "vllm.chat.thinking-token-budget",
      "llamacpp.chat.reasoning-budget-tokens",
    ]),
    minimumBudgetTokens: positiveWholeNumber,
    maximumBudgetTokens: positiveWholeNumber.exactOptional(),
    templateReasoningEfforts: capabilityReasoningEfforts.exactOptional(),
    canDisableReasoning: flag,
  })
  .superRefine((value, refinement) => {
    if (
      value.maximumBudgetTokens !== undefined &&
      value.maximumBudgetTokens < value.minimumBudgetTokens
    ) {
      refinement.addIssue({
        code: "custom",
        path: ["maximumBudgetTokens"],
        message: "must be greater than or equal to minimumBudgetTokens",
      });
    }
  });

const reasoningControlSurfaceSchema: z.ZodType<ReasoningControlSurface> = z.discriminatedUnion(
  "kind",
  [
    unsupportedReasoningSchema,
    toggleReasoningSchema,
    effortReasoningSchema,
    manualReasoningSchema,
    adaptiveReasoningSchema,
    budgetReasoningSchema,
  ],
);

const modelCapabilityOverrideSchema = z.strictObject({
  reasoning: reasoningControlSurfaceSchema.exactOptional(),
  supportsTools: flag.exactOptional(),
} satisfies SchemaShape<ModelCapabilityOverride>);

type CapabilityOverrides = NonNullable<LLMConfig["capabilityOverrides"]>;

/**
 * An object with one entry per key, each built by `valueFor`. The loop fills every key of `keys`,
 * so the finished object has the full `Record<Key, Value>` shape that `Partial` hides while it is
 * being built.
 */
function recordOfKeys<Key extends string, Value>(
  keys: readonly Key[],
  valueFor: (key: Key) => Value,
): Record<Key, Value> {
  const entries: Partial<Record<Key, Value>> = {};
  for (const key of keys) {
    entries[key] = valueFor(key);
  }
  return entries as Record<Key, Value>;
}

const capabilityOverridesShape = recordOfKeys(AVAILABLE_PROVIDERS, () =>
  z.record(nonEmptySafeRecordKey, modelCapabilityOverrideSchema).exactOptional(),
) satisfies SchemaShape<CapabilityOverrides>;

const capabilityOverridesSchema: z.ZodType<FileShape<CapabilityOverrides>> =
  z.strictObject(capabilityOverridesShape);

const llmShape = {
  streamIdleTimeoutMs: positiveWholeNumber.exactOptional(),
  capabilityOverrides: capabilityOverridesSchema.exactOptional(),
  ai_gateway: apiKeyOnly,
  aiapi_network: apiKeyOnly,
  alibaba: apiKeyOnly,
  anthropic: z
    .strictObject({
      api_key: text.exactOptional(),
      workspace_id: text.exactOptional(),
    } satisfies SchemaShape<AnthropicProviderConfig>)
    .exactOptional(),
  cerebras: apiKeyOnly,
  chatgpt: z
    .strictObject({
      account_id: text.exactOptional(),
      plan: text.exactOptional(),
    } satisfies SchemaShape<ChatGPTProviderConfig>)
    .exactOptional(),
  claude_code: z
    .strictObject({
      enabled: z.boolean().exactOptional(),
      cli_path: text.exactOptional(),
    } satisfies SchemaShape<ClaudeCodeProviderConfig>)
    .exactOptional(),
  deepseek: apiKeyOnly,
  fireworks: apiKeyOnly,
  gemini: apiKeyOnly,
  groq: apiKeyOnly,
  llamacpp: z
    .strictObject({
      api_key: text.exactOptional(),
      base_url: text.exactOptional(),
    } satisfies SchemaShape<LlamaCppProviderConfig>)
    .exactOptional(),
  martllm: apiKeyOnly,
  minimax: apiKeyOnly,
  mistral: apiKeyOnly,
  moonshotai: apiKeyOnly,
  nodecode: apiKeyOnly,
  nvidia: apiKeyOnly,
  ollama: z
    .strictObject({
      api_key: text.exactOptional(),
      base_url: text.exactOptional(),
      keep_alive: text.exactOptional(),
    } satisfies SchemaShape<OllamaProviderConfig>)
    .exactOptional(),
  openai: apiKeyOnly,
  openrouter: z
    .strictObject({
      api_key: text.exactOptional(),
      zdr: flag.exactOptional(),
      sort: z.enum(OPENROUTER_PROVIDER_SORTS).exactOptional(),
    } satisfies SchemaShape<OpenRouterProviderConfig>)
    .exactOptional(),
  orcarouter: apiKeyOnly,
  refuseless: apiKeyOnly,
  sglang: z
    .strictObject({
      api_key: text.exactOptional(),
      base_url: text.exactOptional(),
    } satisfies SchemaShape<SglangProviderConfig>)
    .exactOptional(),
  togetherai: apiKeyOnly,
  trustedrouter: apiKeyOnly,
  vllm: z
    .strictObject({
      api_key: text.exactOptional(),
      base_url: text.exactOptional(),
    } satisfies SchemaShape<VllmProviderConfig>)
    .exactOptional(),
  xai: apiKeyOnly,
  zhipuai: apiKeyOnly,
} satisfies SchemaShape<LLMConfig> & Record<(typeof AVAILABLE_PROVIDERS)[number], unknown>;

const webSearchShape = {
  exa: apiKeyOnly,
  parallel: apiKeyOnly,
  tavily: apiKeyOnly,
  brave: apiKeyOnly,
  perplexity: apiKeyOnly,
  linkup: apiKeyOnly,
  treg: apiKeyOnly,
  keenable: apiKeyOnly,
  providers: z.array(z.enum(WEB_SEARCH_PROVIDERS)).exactOptional(),
  preferBuiltin: z.boolean().exactOptional(),
} satisfies SchemaShape<WebSearchConfig>;

const privateHostEntry = described(
  z.string().superRefine((entry, refinement) => {
    const problem = describePrivateHostEntryError(entry);
    if (problem !== undefined) {
      refinement.addIssue({ code: "custom", message: problem });
    }
  }),
  "a hostname, *.suffix wildcard, IP address or CIDR block",
);

const httpUrlEntry = described(
  z.string().superRefine((entry, refinement) => {
    const problem = describeHttpUrlPatternError(entry);
    if (problem !== undefined) {
      refinement.addIssue({ code: "custom", message: problem });
    }
  }),
  "an exact HTTP(S) URL or trailing /* path prefix",
);

const browserEndpointUrl = described(
  z.url({ protocol: /^(https?|wss?)$/ }),
  "an http(s):// or ws(s):// DevTools URL",
);

const networkShape = {
  allowPrivateHosts: z.array(privateHostEntry).max(MAX_PRIVATE_HOST_ENTRIES).exactOptional(),
  httpApproval: z
    .union([z.literal("allow"), z.array(httpUrlEntry).max(MAX_HTTP_URL_PATTERNS)])
    .exactOptional(),
} satisfies SchemaShape<NetworkConfig>;

const browserShape = {
  headless: z.boolean().exactOptional(),
  endpoint: browserEndpointUrl.exactOptional(),
} satisfies SchemaShape<BrowserConfig>;

const streamingShape = {
  enabled: z.union([flag, z.literal("auto")]).exactOptional(),
  textBufferMs: wholeNumber.exactOptional(),
} satisfies SchemaShape<StreamingConfig>;

const outputShape = {
  showReasoning: flag.exactOptional(),
  showToolExecution: flag.exactOptional(),
  collapseReasoning: flag.exactOptional(),
  mode: exhaustiveEnum<OutputMode>()(["rendered", "hybrid", "raw", "quiet"]).exactOptional(),
  colorProfile: exhaustiveEnum<ColorProfile>()(["full", "basic", "none"]).exactOptional(),
  showMetrics: flag.exactOptional(),
  streaming: z.strictObject(streamingShape).exactOptional(),
} satisfies SchemaShape<OutputConfig>;

const notifyEvents = z.array(z.enum(NOTIFY_SUBSCRIBABLE_EVENTS));
const httpUrl = described(z.url({ protocol: /^https?$/ }), "an http:// or https:// URL");

/** Target names are storage keys: the outbox keeps one file per target. */
const targetName = described(
  z.string().regex(NOTIFY_TARGET_NAME_PATTERN),
  "a lowercase name of letters, digits, - and _",
);

const targetCommon = { name: targetName, events: notifyEvents.exactOptional() };

const desktopTargetShape = {
  ...targetCommon,
  kind: z.literal("desktop"),
} satisfies SchemaShape<DesktopNotifyTarget>;

const ntfyTargetShape = {
  ...targetCommon,
  kind: z.literal("ntfy"),
  url: httpUrl,
} satisfies SchemaShape<NtfyNotifyTarget>;

const webhookTargetShape = {
  ...targetCommon,
  kind: z.literal("webhook"),
  url: httpUrl,
} satisfies SchemaShape<WebhookNotifyTarget>;

const telegramTargetShape = {
  ...targetCommon,
  kind: z.literal("telegram"),
  chatId: z.string().min(1),
  apiBaseUrl: httpUrl.exactOptional(),
  approveFromChat: flag.exactOptional(),
} satisfies SchemaShape<TelegramNotifyTarget>;

const discordTargetShape = {
  ...targetCommon,
  kind: z.literal("discord"),
  channelId: text.exactOptional(),
  apiBaseUrl: httpUrl.exactOptional(),
  approveFromChat: flag.exactOptional(),
} satisfies SchemaShape<DiscordNotifyTarget>;

const notifyTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject(desktopTargetShape),
  z.strictObject(ntfyTargetShape),
  z.strictObject(webhookTargetShape),
  z.strictObject(telegramTargetShape),
  z.strictObject(discordTargetShape),
]);

const notifyShape = {
  targets: z
    .array(notifyTargetSchema)
    .refine(
      (targets) => new Set(targets.map((target) => target.name)).size === targets.length,
      "every target needs its own name",
    )
    .exactOptional(),
} satisfies SchemaShape<NotifyConfig>;

const notificationsShape = {
  enabled: flag.exactOptional(),
  sound: flag.exactOptional(),
  terminal: exhaustiveEnum<TerminalNotificationSetting>()(
    TERMINAL_NOTIFICATION_SETTINGS,
  ).exactOptional(),
} satisfies SchemaShape<NotificationsConfig>;

const dollars = described(z.number().positive(), "a number greater than 0");

const costCapsShape = {
  dailyCostUSD: dollars.exactOptional(),
  monthlyCostUSD: dollars.exactOptional(),
} satisfies SchemaShape<CostCaps>;

const daemonShape = {
  token: text.exactOptional(),
  ...costCapsShape,
  dailyTokens: positiveWholeNumber.exactOptional(),
  goals: z.strictObject(costCapsShape).exactOptional(),
  agents: z.record(nonEmptySafeRecordKey, z.strictObject(costCapsShape)).exactOptional(),
} satisfies SchemaShape<DaemonConfig & { readonly token?: string }>;

type OtlpSignal = NonNullable<OtlpTelemetryConfig["signals"]>[number];

const otlpShape = {
  enabled: flag.exactOptional(),
  signals: z.array(exhaustiveEnum<OtlpSignal>()(["traces", "logs", "metrics"])).exactOptional(),
  endpoint: text.exactOptional(),
  tracesEndpoint: text.exactOptional(),
  logsEndpoint: text.exactOptional(),
  metricsEndpoint: text.exactOptional(),
  headers: z.record(safeRecordKey, text).exactOptional(),
  serviceName: text.exactOptional(),
  resourceAttributes: z.record(safeRecordKey, text).exactOptional(),
  timeoutMs: wholeNumber.exactOptional(),
  maxQueuedBytes: positiveWholeNumber.exactOptional(),
  maxQueueAgeMs: positiveWholeNumber.exactOptional(),
  metricExportIntervalMs: positiveWholeNumber.exactOptional(),
} satisfies SchemaShape<OtlpTelemetryConfig>;

const telemetryShape = {
  enabled: flag.exactOptional(),
  storagePath: text.exactOptional(),
  bufferSize: wholeNumber.exactOptional(),
  flushIntervalMs: wholeNumber.exactOptional(),
  retentionDays: wholeNumber.exactOptional(),
  otlp: z.strictObject(otlpShape).exactOptional(),
} satisfies SchemaShape<TelemetryConfig>;

const contextRatio = described(z.number().gt(0).lt(1), "a number greater than 0 and less than 1");
const compactContextRatio = described(
  z.number().gt(0).lt(0.95),
  "a number greater than 0 and less than 0.95",
);

const contextShape = {
  warnThresholdRatio: contextRatio.exactOptional(),
  compactThresholdRatio: compactContextRatio.exactOptional(),
} satisfies SchemaShape<ContextConfig>;

const contextSchema = z.strictObject(contextShape).superRefine((context, refinement) => {
  if (
    context.warnThresholdRatio !== undefined &&
    context.compactThresholdRatio !== undefined &&
    context.warnThresholdRatio >= context.compactThresholdRatio
  ) {
    refinement.addIssue({
      code: "custom",
      path: ["warnThresholdRatio"],
      message: "a number below compactThresholdRatio",
    });
  }
});

const schedulerShape = {
  mode: exhaustiveEnum<SchedulerMode>()(["auto", "in-process"]).exactOptional(),
} satisfies SchemaShape<SchedulerConfig>;

const chatShape = {
  defaultCostLimitUSD: dollars.exactOptional(),
  defaultApprovalMode: exhaustiveEnum<ChatApprovalMode>()(["safe", "yolo"]).exactOptional(),
} satisfies SchemaShape<ChatConfig>;

const shellShape = {
  confinement: exhaustiveEnum<WriteConfinementMode>()(["off", "on"]).exactOptional(),
} satisfies SchemaShape<ShellConfig>;

const uiShape = {
  theme: described(
    z.string().regex(/^[a-z0-9][a-z0-9-]*(:(dark|light))?$/),
    "a theme name, optionally with :dark or :light",
  ).exactOptional(),
  canvas: exhaustiveEnum<UiCanvasMode>()(["inherit", "painted"]).exactOptional(),
} satisfies SchemaShape<UiConfig>;

const mcpOverrideShape = {
  enabled: flag.exactOptional(),
  trusted: flag.exactOptional(),
} satisfies SchemaShape<MCPServerOverride>;

/** The value under one `mcpServers.<name>` key: the enabled/trusted override Jazz owns. */
const mcpOverrideSchema = z.strictObject(mcpOverrideShape);

const runBudgetShape = {
  maxTokens: positiveWholeNumber.exactOptional(),
  maxCostUSD: described(z.number().positive(), "a number greater than 0").exactOptional(),
  maxDurationMs: positiveWholeNumber.exactOptional(),
} satisfies SchemaShape<RunBudget>;

/** The limits every remote door's config carries. See `DoorLimits`. */
const doorLimitsShape = {
  budget: z.strictObject(runBudgetShape).exactOptional(),
  maxConcurrentRuns: positiveWholeNumber.exactOptional(),
} satisfies SchemaShape<DoorLimits>;

/**
 * Refuse a door whose name reads the same secret environment variable as an earlier door of the
 * same kind. Otherwise `JAZZ_WEBHOOK_TOKEN_A_B` would authenticate both `a.b` and `a_b`.
 */
function distinctSecretEnvVars(
  doors: readonly { readonly name: string }[],
  refinement: z.RefinementCtx,
): void {
  const firstBySuffix = new Map<string, string>();
  doors.forEach((door, index) => {
    const suffix = secretEnvVarSuffix(door.name);
    const earlier = firstBySuffix.get(suffix);
    if (earlier === undefined) {
      firstBySuffix.set(suffix, door.name);
      return;
    }
    refinement.addIssue({
      code: "custom",
      path: [index, "name"],
      message: `a name distinct from "${earlier}" once case and punctuation are ignored`,
    });
  });
}

const peerShape = {
  name: z.string().min(1),
  url: text.exactOptional(),
  disclosure: z.enum(DISCLOSURE_TIERS).exactOptional(),
  persona: text.exactOptional(),
  allow: names.exactOptional(),
  ...doorLimitsShape,
} satisfies SchemaShape<PeerConfig>;

const hostShape = {
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  sshTarget: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/),
  workspacePath: z
    .string()
    .regex(/^\/(?:[a-zA-Z0-9._-]+\/?)+$/)
    .refine((value) => value.split("/").every((part) => part !== ".." && part !== ".")),
  allowFileSecrets: z.boolean().exactOptional(),
} satisfies SchemaShape<HostProfile>;

const webhookShape = {
  name: z.string().min(1),
  agentId: z.string().min(1),
  promptTemplate: text,
  description: text.exactOptional(),
  conversation: exhaustiveEnum<WebhookConversationMode>()([
    "ephemeral",
    "threaded",
  ]).exactOptional(),
  disclosure: z.enum(DISCLOSURE_TIERS).exactOptional(),
  allow: names.exactOptional(),
  signature: z
    .strictObject({
      format: exhaustiveEnum<WebhookSignatureFormat>()(["hmac-sha256"]),
      header: z.string().min(1).exactOptional(),
      prefix: text.exactOptional(),
    } satisfies SchemaShape<WebhookSignature>)
    .exactOptional(),
  deliveryIdHeader: z.string().min(1).exactOptional(),
  ...doorLimitsShape,
} satisfies SchemaShape<WebhookConfig>;

const namedCompanionShape = {
  provider: z.enum(AVAILABLE_PROVIDERS),
  model: z.string().trim().min(1),
  base_url: described(
    z.string().refine(isPlainHttpUrl),
    "an http(s) URL without credentials",
  ).exactOptional(),
  api_key: text.exactOptional(),
  accepts: z
    .array(exhaustiveEnum<AttachmentKind>()(["image", "pdf", "audio", "video"]))
    .min(1)
    .exactOptional(),
  prompt: z.string().min(1).exactOptional(),
} satisfies SchemaShape<NamedCompanionConfig>;

/** An `http(s)` URL with no `user:password@`; a credential belongs in the keyring. */
function isPlainHttpUrl(value: string): boolean {
  if (!URL.canParse(value)) {
    return false;
  }
  const url = new URL(value);
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === ""
  );
}

const companionNameKey = described(
  nonEmptySafeRecordKey.refine(isCompanionName),
  "a name of lowercase letters, digits and - (e.g. my-ocr)",
);

const configFileShape = {
  storage: storageSchema.exactOptional(),
  logging: z.strictObject(loggingShape).exactOptional(),
  llm: z.strictObject(llmShape).exactOptional(),
  web_search: z.strictObject(webSearchShape).exactOptional(),
  network: z.strictObject(networkShape).exactOptional(),
  browser: z.strictObject(browserShape).exactOptional(),
  output: z.strictObject(outputShape).exactOptional(),
  mcpServers: z.record(safeRecordKey, mcpOverrideSchema).exactOptional(),
  notifications: z.strictObject(notificationsShape).exactOptional(),
  autoApprovedCommands: names.exactOptional(),
  telemetry: z.strictObject(telemetryShape).exactOptional(),
  maxRetries: wholeNumber.exactOptional(),
  editor: text.exactOptional(),
  maxSubagentDepth: wholeNumber.exactOptional(),
  maxLiveSubagents: positiveWholeNumber.exactOptional(),
  maxIterations: iterationCap.exactOptional(),
  maxSubagentIterations: iterationCap.exactOptional(),
  maxCostUSD: described(z.number().positive(), "a number greater than 0").exactOptional(),
  maxTokens: positiveWholeNumber.exactOptional(),
  maxDurationMs: positiveWholeNumber.exactOptional(),
  context: contextSchema.exactOptional(),
  history: z.strictObject(historyShape).exactOptional(),
  workspaceMaxTotalBytesPerAgent: positiveWholeNumber.exactOptional(),
  scheduler: z.strictObject(schedulerShape).exactOptional(),
  peers: z.array(z.strictObject(peerShape)).superRefine(distinctSecretEnvVars).exactOptional(),
  hosts: z.array(z.strictObject(hostShape)).exactOptional(),
  webhooks: z
    .array(z.strictObject(webhookShape))
    .superRefine(distinctSecretEnvVars)
    .exactOptional(),
  daemon: z.strictObject(daemonShape).exactOptional(),
  notify: z.strictObject(notifyShape).exactOptional(),
  ui: z.strictObject(uiShape).exactOptional(),
  chat: z.strictObject(chatShape).exactOptional(),
  shell: z.strictObject(shellShape).exactOptional(),
  companions: z.record(companionNameKey, z.strictObject(namedCompanionShape)).exactOptional(),
} satisfies SchemaShape<ConfigFileContents>;

/** A whole config file, as it may appear on disk. */
export const ConfigFileSchema = z.strictObject(configFileShape);

/** A config file after `parseConfigFile`: only valid values, only known keys. */
export type ConfigFile = z.infer<typeof ConfigFileSchema>;

/** The runtime shape `mcpServers` merges into; re-exported so callers need not know both modules. */
export type { MCPServerConfig };

type Path = readonly PropertyKey[];

/** Strip `.exactOptional()`, which never changes what a present value must look like. */
function unwrap(schema: z.ZodType): z.ZodType {
  let current = schema;
  while (current instanceof z.ZodExactOptional || current instanceof z.ZodOptional) {
    current = current.unwrap() as z.ZodType;
  }
  return current;
}

/**
 * The option of a discriminated union that `value` selects, by its discriminator. Undefined
 * when there is no value to read or no option claims it, so callers fall back to trying
 * every option.
 */
function selectedOption(union: z.ZodDiscriminatedUnion, value: unknown): z.ZodType | undefined {
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  const discriminator = union.def.discriminator;
  const selector = (value as Record<string, unknown>)[discriminator];
  return (union.options as readonly z.ZodType[]).find((option) => {
    const inner = unwrap(option);
    if (!(inner instanceof z.ZodObject)) {
      return false;
    }
    const field = inner.shape[discriminator] as z.ZodType | undefined;
    return field instanceof z.ZodLiteral && field.values.has(selector as never);
  });
}

function childSchema(
  schema: z.ZodType,
  segment: PropertyKey,
  value?: unknown,
): z.ZodType | undefined {
  const inner = unwrap(schema);
  if (inner instanceof z.ZodDiscriminatedUnion) {
    const selected = selectedOption(inner, value);
    if (selected !== undefined) {
      return childSchema(selected, segment, value);
    }
  }
  if (inner instanceof z.ZodUnion) {
    for (const option of inner.options as readonly z.ZodType[]) {
      const child = childSchema(option, segment);
      if (child !== undefined) {
        return child;
      }
    }
    return undefined;
  }
  if (inner instanceof z.ZodObject) {
    return typeof segment === "string" && Object.hasOwn(inner.shape, segment)
      ? (inner.shape[segment] as z.ZodType)
      : undefined;
  }
  if (inner instanceof z.ZodRecord) {
    return typeof segment === "string" ? (inner.valueType as z.ZodType) : undefined;
  }
  if (inner instanceof z.ZodArray) {
    return typeof segment === "number" ? (inner.element as z.ZodType) : undefined;
  }
  return undefined;
}

/**
 * The schema at `path`. With the config `value` it walks alongside, a discriminated union
 * resolves to the option the value's discriminator selects, so a `kind: "effort"` entry is
 * described by the effort schema rather than whichever option happens to come first.
 */
function schemaFrom(root: z.ZodType, path: Path, value?: unknown): z.ZodType | undefined {
  let current: z.ZodType | undefined = root;
  let currentValue = value;
  for (const segment of path) {
    if (current === undefined) {
      return undefined;
    }
    current = childSchema(current, segment, currentValue);
    currentValue =
      currentValue !== null && typeof currentValue === "object"
        ? (currentValue as Record<PropertyKey, unknown>)[segment]
        : undefined;
  }
  return current;
}

function schemaAt(path: Path, value?: unknown): z.ZodType | undefined {
  return schemaFrom(ConfigFileSchema, path, value);
}

/** Render a path the way a person would type it: `webhooks[1].promptTemplate`. */
export function formatConfigPath(path: Path): string {
  let out = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      out += `[${segment}]`;
      continue;
    }
    const key = joinConfigPath([String(segment)]);
    out += out === "" ? key : `.${key}`;
  }
  return out;
}

function formatList(items: readonly string[]): string {
  if (items.length <= 1) {
    return items[0] ?? "";
  }
  if (items.length === 2) {
    return `${items[0]} or ${items[1]}`;
  }
  return `${items.slice(0, -1).join(", ")}, or ${items[items.length - 1]}`;
}

function describeNumber(schema: z.ZodNumber): string {
  const described = expectedDescriptions.get(schema);
  if (described !== undefined) {
    return described;
  }
  const kind = schema.isInt ? "a whole number" : "a number";
  return kind;
}

function alternatives(schema: z.ZodType): string[] {
  const inner = unwrap(schema);
  const described = expectedDescriptions.get(inner);
  if (described !== undefined) {
    return [described];
  }
  if (inner instanceof z.ZodBoolean) {
    return ["true", "false"];
  }
  if (inner instanceof z.ZodEnum) {
    return inner.options.map(String);
  }
  if (inner instanceof z.ZodLiteral) {
    return [...inner.values].map(String);
  }
  if (inner instanceof z.ZodUnion) {
    return (inner.options as readonly z.ZodType[]).flatMap(alternatives);
  }
  if (inner instanceof z.ZodNumber) {
    return [describeNumber(inner)];
  }
  if (inner instanceof z.ZodString) {
    return ["text"];
  }
  if (inner instanceof z.ZodArray) {
    const element = unwrap(inner.element as z.ZodType);
    return isStructured(element) ? ["a list"] : [`a list of ${describeExpected(element)}`];
  }
  return ["an object"];
}

/** What a value at this schema must look like, in words: "a whole number of 0 or more". */
export function describeExpected(schema: z.ZodType | undefined): string {
  return schema === undefined ? "nothing (not a setting)" : formatList(alternatives(schema));
}

function knownKeysAt(path: Path): readonly string[] {
  const schema = schemaAt(path);
  const inner = schema === undefined ? undefined : unwrap(schema);
  return inner instanceof z.ZodObject ? Object.keys(inner.shape) : [];
}

/** One thing `parseConfigFile` removed, and why. */
export type ConfigIssue =
  | {
      readonly kind: "unknown-key";
      /** Where the key was. */
      readonly path: string;
      /** What was removed: the key itself, or the whole list entry it sat in. */
      readonly removed: string;
      /** The setting a typo most plausibly meant. */
      readonly suggestion?: string;
    }
  | {
      readonly kind: "invalid-value";
      readonly path: string;
      readonly removed: string;
      /** What the value had to be, in words. */
      readonly expected: string;
      /** What the file actually held; `undefined` when a required field was missing. */
      readonly actual: unknown;
    };

export interface ConfigFileParse {
  readonly config: ConfigFile;
  readonly issues: readonly ConfigIssue[];
}

/**
 * Check invariants that can span independently valid files after they are merged.
 *
 * A global warning threshold and a project compaction threshold are each valid alone, yet their
 * combination can invert the required warning-before-compaction order. Structural Zod validation
 * cannot see across those ownership boundaries, so the effective view gets this final check.
 */
export function validateEffectiveConfig(
  config: Pick<AppConfig, "context">,
): readonly ConfigIssue[] {
  const warn = config.context?.warnThresholdRatio;
  const compact = config.context?.compactThresholdRatio;
  if (warn === undefined || compact === undefined || warn < compact) {
    return [];
  }
  return [
    {
      kind: "invalid-value",
      path: "context.warnThresholdRatio",
      removed: "context.warnThresholdRatio",
      expected: "a number below context.compactThresholdRatio",
      actual: warn,
    },
  ];
}

/**
 * Where to cut for a problem at `path`: the whole list entry when the problem is inside one, since
 * a webhook or peer missing a field is not a smaller webhook or peer but a broken one.
 */
function removalPath(path: Path): Path {
  const index = path.findIndex((segment) => typeof segment === "number");
  return index === -1 ? path : path.slice(0, index + 1);
}

/** A missing required child makes its containing object invalid, so discard that object whole. */
function issueRemovalPath(path: Path, actual: unknown): Path {
  if (actual === undefined && path.length > 1) {
    return removalPath(path.slice(0, -1));
  }
  return removalPath(path);
}

function removeAll(root: Record<string, unknown>, paths: readonly Path[]): void {
  const listRemovals = new Map<unknown[], Set<number>>();
  for (const path of paths) {
    let parent: unknown = root;
    for (const segment of path.slice(0, -1)) {
      parent =
        parent !== null && typeof parent === "object"
          ? (parent as Record<PropertyKey, unknown>)[segment]
          : undefined;
    }
    const last = path[path.length - 1];
    if (last === undefined || parent === null || typeof parent !== "object") {
      continue;
    }
    if (Array.isArray(parent) && typeof last === "number") {
      const indices = listRemovals.get(parent) ?? new Set<number>();
      indices.add(last);
      listRemovals.set(parent, indices);
    } else {
      delete (parent as Record<PropertyKey, unknown>)[last];
    }
  }
  for (const [list, indices] of listRemovals) {
    for (const index of [...indices].sort((left, right) => right - left)) {
      list.splice(index, 1);
    }
  }
}

function valueAtPath(root: Record<string, unknown>, path: Path): unknown {
  let value: unknown = root;
  for (const segment of path) {
    if (value === null || typeof value !== "object") {
      return undefined;
    }
    value = (value as Record<PropertyKey, unknown>)[segment];
  }
  return value;
}

/** Removal can only shrink the input, so a pass that finds nothing new to remove never repeats. */
const MAX_PARSE_PASSES = 16;

/**
 * Check one config file, removing whatever does not fit the schema and reporting each removal.
 *
 * Removal happens in passes because zod reports a problem inside a list entry and a problem with
 * the entry's siblings independently; cutting everything reported and parsing again converges on
 * the largest valid subset of the file. The input is never mutated.
 */
export function parseConfigFile(contents: Readonly<Record<string, unknown>>): ConfigFileParse {
  const working = structuredClone(contents) as Record<string, unknown>;
  const issues: ConfigIssue[] = [];

  for (let pass = 0; pass < MAX_PARSE_PASSES; pass++) {
    const result = ConfigFileSchema.safeParse(working, { reportInput: true });
    if (result.success) {
      return { config: result.data, issues };
    }

    const removals: Path[] = [];
    for (const issue of result.error.issues) {
      if (issue.code === "unrecognized_keys") {
        const known = knownKeysAt(issue.path);
        for (const key of issue.keys) {
          const path = [...issue.path, key];
          const removed = removalPath(path);
          const suggestion = closestMatch(key, known);
          issues.push({
            kind: "unknown-key",
            path: formatConfigPath(path),
            removed: formatConfigPath(removed),
            ...(suggestion !== undefined
              ? { suggestion: formatConfigPath([...issue.path, suggestion]) }
              : {}),
          });
          removals.push(removed);
        }
        continue;
      }
      const actual = valueAtPath(working, issue.path);
      const removed = issueRemovalPath(issue.path, actual);
      issues.push({
        kind: "invalid-value",
        path: formatConfigPath(issue.path),
        removed: formatConfigPath(removed),
        // A refinement names its own rule; a structural issue is described from the schema.
        expected:
          issue.code === "custom" ? issue.message : describeExpected(schemaAt(issue.path, working)),
        actual,
      });
      removals.push(removed);
    }

    if (removals.some((path) => path.length === 0)) {
      return { config: {}, issues };
    }
    removeAll(working, removals);
  }

  return { config: {}, issues };
}

function describeActual(actual: unknown, redacted: boolean): string {
  if (actual === undefined) {
    return "nothing";
  }
  if (redacted) {
    return Array.isArray(actual) ? "a list" : `a ${typeof actual}`;
  }
  const rendered = JSON.stringify(actual) ?? `a ${typeof actual}`;
  return rendered.length > 60 ? `${rendered.slice(0, 57)}...` : rendered;
}

/**
 * Render `parseConfigFile`'s report as one block for stderr, or `undefined` when there is nothing
 * to say.
 *
 * `isSecretPath` comes from the caller because the secret registry lives with the config service,
 * not in core; a value found at a secret path is described by its type and never echoed.
 */
export function formatConfigIssues(
  filePath: string,
  issues: readonly ConfigIssue[],
  isSecretPath: (path: string) => boolean,
): string | undefined {
  if (issues.length === 0) {
    return undefined;
  }
  const lines = issues.map((issue) => {
    const entry = issue.removed === issue.path ? "" : ` (${issue.removed} is ignored as a whole)`;
    if (issue.kind === "unknown-key") {
      const hint = issue.suggestion === undefined ? "" : ` — did you mean ${issue.suggestion}?`;
      return `  ${issue.path}: not a setting${hint}${entry}`;
    }
    const actual = describeActual(issue.actual, isSecretPath(issue.path));
    return `  ${issue.path}: expected ${issue.expected}, got ${actual}${entry}`;
  });
  const noun = issues.length === 1 ? "entry" : "entries";
  return `jazz: invalid configuration in ${filePath} (${issues.length} ${noun}):\n${lines.join("\n")}\n`;
}

/** How `jazz config set` should treat a path: a single value, a section, or not a setting at all. */
export type ConfigPathResolution =
  | { readonly known: true; readonly structured: boolean }
  | { readonly known: false; readonly suggestion?: string };

function parsePath(path: string): readonly string[] | undefined {
  const segments = splitConfigPath(path);
  return segments?.every((segment) => !unsafePathSegments.has(segment)) ? segments : undefined;
}

const MCP_SERVERS = "mcpServers";

/**
 * The literal server name in a whole-entry `mcpServers.<name>` write, or `undefined`.
 *
 * `mcpServers` is a record keyed by free-form server names, so a name may contain dots
 * (`com.example.mcp`). A whole-entry write carries the override object, so its name is the entire
 * remainder taken literally rather than dot-split into a nested path. The per-field forms
 * (`mcpServers.<name>.enabled` / `.trusted`) carry a boolean and stay on the generic dotted path.
 */
export function mcpServerEntryName(path: string, value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const prefix = `${MCP_SERVERS}.`;
  if (!path.startsWith(prefix)) {
    return undefined;
  }
  const name = path.slice(prefix.length);
  if (name === "" || name.split(".").some((segment) => unsafePathSegments.has(segment))) {
    return undefined;
  }
  return name;
}

function isStructured(schema: z.ZodType): boolean {
  const inner = unwrap(schema);
  if (inner instanceof z.ZodArray) {
    const element = unwrap(inner.element as z.ZodType);
    return element instanceof z.ZodArray || isStructured(element);
  }
  return inner instanceof z.ZodObject || inner instanceof z.ZodRecord;
}

function suggestPath(segments: readonly string[]): string | undefined {
  for (let depth = 0; depth < segments.length; depth++) {
    const prefix = segments.slice(0, depth);
    const segment = segments[depth] as string;
    if (schemaAt([...prefix, segment]) !== undefined) {
      continue;
    }
    const guess = closestMatch(segment, knownKeysAt(prefix));
    if (guess === undefined) {
      return undefined;
    }
    const suggested = [...prefix, guess, ...segments.slice(depth + 1)];
    return schemaAt(suggested) === undefined ? undefined : joinConfigPath(suggested);
  }
  return undefined;
}

/**
 * Whether a dotted path names something in a config file. List entries are not addressable by
 * index: `peers` and `webhooks` are replaced whole, never patched one field at a time.
 */
export function resolveConfigPath(path: string): ConfigPathResolution {
  const segments = parsePath(path);
  if (segments === undefined) {
    return { known: false };
  }
  const schema = schemaAt(segments);
  if (schema === undefined) {
    const suggestion = suggestPath(segments);
    return suggestion === undefined ? { known: false } : { known: false, suggestion };
  }
  return { known: true, structured: isStructured(schema) };
}

/** The broad kind of value a setting holds, for choosing how to explain a refusal. */
export type ConfigValueKind = "whole-number" | "number" | "boolean" | "choice" | "text" | "list";

/** A value `jazz config set` can store: a scalar, or a list of scalars given comma-separated. */
export type ConfigScalarInput = string | number | boolean | readonly string[];

export type ConfigInput =
  | { readonly ok: true; readonly value: ConfigScalarInput }
  | { readonly ok: false; readonly reason: "unknown-key"; readonly suggestion?: string }
  | { readonly ok: false; readonly reason: "structured" }
  | {
      readonly ok: false;
      readonly reason: "invalid";
      readonly expected: string;
      readonly kind: ConfigValueKind;
    };

function valueKind(schema: z.ZodType): ConfigValueKind {
  const inner = unwrap(schema);
  if (inner instanceof z.ZodArray) {
    return "list";
  }
  if (inner instanceof z.ZodNumber) {
    return inner.isInt ? "whole-number" : "number";
  }
  if (inner instanceof z.ZodBoolean) {
    return "boolean";
  }
  if (inner instanceof z.ZodString) {
    return "text";
  }
  return "choice";
}

const TRUE_LITERALS: ReadonlySet<string> = new Set(["true", "yes", "on", "1"]);
const FALSE_LITERALS: ReadonlySet<string> = new Set(["false", "no", "off", "0"]);

function readings(raw: string, schema: z.ZodType): readonly ConfigScalarInput[] {
  const trimmed = raw.trim();
  if (unwrap(schema) instanceof z.ZodArray) {
    return [
      trimmed
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ""),
    ];
  }
  const lowered = trimmed.toLowerCase();
  const out: (string | number | boolean)[] = [raw, lowered];
  if (TRUE_LITERALS.has(lowered)) {
    out.push(true);
  }
  if (FALSE_LITERALS.has(lowered)) {
    out.push(false);
  }
  // Number() rather than parseFloat: "600000ms" must be refused, not read as its prefix.
  const numeric = Number(trimmed);
  if (trimmed !== "" && Number.isFinite(numeric)) {
    out.push(numeric);
  }
  return out;
}

/**
 * Read one `jazz config set` argument as the type its path declares.
 *
 * Each plausible reading of the string is tried against the setting's schema, text first, so a
 * text setting keeps exactly what was typed (`keep_alive` stays `"-1"`) while a numeric one gets
 * a number. A value no reading satisfies is refused rather than stored as a string, because a
 * string in a numeric or boolean field is ignored by everything that reads it.
 */
export function parseConfigInput(path: string, raw: string): ConfigInput {
  const resolution = resolveConfigPath(path);
  if (!resolution.known) {
    return resolution.suggestion === undefined
      ? { ok: false, reason: "unknown-key" }
      : { ok: false, reason: "unknown-key", suggestion: resolution.suggestion };
  }
  if (resolution.structured) {
    return { ok: false, reason: "structured" };
  }

  const schema = schemaAt(parsePath(path) ?? []) as z.ZodType;
  for (const reading of readings(raw, schema)) {
    if (schema.safeParse(reading).success) {
      return { ok: true, value: reading };
    }
  }
  return {
    ok: false,
    reason: "invalid",
    expected: describeExpected(schema),
    kind: valueKind(schema),
  };
}

export type ConfigWriteCheck =
  { readonly ok: true } | { readonly ok: false; readonly problem: string };

/**
 * Check a value bound for `path` before it is written. `undefined` always passes: it clears the
 * setting. Secrets are the caller's to route and are not checked here.
 */
export function checkConfigWrite(path: string, value: unknown): ConfigWriteCheck {
  const mcpName = mcpServerEntryName(path, value);
  if (mcpName !== undefined) {
    return checkAgainst(mcpOverrideSchema, [MCP_SERVERS, mcpName], value);
  }
  const segments = parsePath(path);
  const schema = segments === undefined ? undefined : schemaAt(segments);
  if (segments === undefined || schema === undefined) {
    return { ok: false, problem: `"${path}" is not a setting` };
  }
  if (value === undefined) {
    return { ok: true };
  }
  return checkAgainst(schema, segments, value);
}

/** Validate `value` against `schema` rooted at `prefix`, naming the offending path on failure. */
function checkAgainst(schema: z.ZodType, prefix: Path, value: unknown): ConfigWriteCheck {
  const result = schema.safeParse(value);
  if (result.success) {
    return { ok: true };
  }
  const issue = result.error.issues[0];
  const relativePath = issue?.path ?? [];
  const expected =
    issue?.code === "unrecognized_keys"
      ? `no key named ${issue.keys.map((key) => `"${key}"`).join(", ")}`
      : describeExpected(schemaFrom(schema, relativePath));
  return {
    ok: false,
    problem: `${formatConfigPath([...prefix, ...relativePath])} expected ${expected}`,
  };
}

/** A path that goes through one entry of a list of named entries, like `webhooks.<name>.token`. */
export interface NamedListEntry {
  /** The list's own path, like `["notify", "targets"]`. */
  readonly listPath: readonly string[];
  /** The `name` of the entry the path goes through. */
  readonly entryName: string;
}

/**
 * The list entry a path goes through, read from the schema: `notify.targets.phone.botToken`
 * goes through the `notify.targets` entry named `phone`. Undefined for a path through no list.
 * Such a path has no place in config.json: a list holds entries, and a dotted write into it
 * would turn it into an object.
 */
export function namedListEntryOf(path: string): NamedListEntry | undefined {
  const segments = parsePath(path);
  if (segments === undefined) {
    return undefined;
  }
  let current: z.ZodType | undefined = ConfigFileSchema;
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (current === undefined) {
      return undefined;
    }
    if (unwrap(current) instanceof z.ZodArray) {
      return { listPath: segments.slice(0, index), entryName: segments[index] as string };
    }
    current = childSchema(current, segments[index] as string);
  }
  return undefined;
}

/**
 * The list entry `path` goes through when `config` has no entry by that name, so a value for
 * it (a target's bot token, a webhook's secret) would belong to nothing. Undefined when the
 * entry exists or the path goes through no list.
 */
export function missingNamedListEntry(config: object, path: string): NamedListEntry | undefined {
  const entry = namedListEntryOf(path);
  if (entry === undefined) {
    return undefined;
  }
  let list: unknown = config;
  for (const segment of entry.listPath) {
    list =
      list !== null && typeof list === "object"
        ? (list as Record<string, unknown>)[segment]
        : undefined;
  }
  const exists =
    Array.isArray(list) &&
    list.some(
      (candidate: unknown) =>
        candidate !== null &&
        typeof candidate === "object" &&
        (candidate as { name?: unknown }).name === entry.entryName,
    );
  return exists ? undefined : entry;
}
