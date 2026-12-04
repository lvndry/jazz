/**
 * Composition root: builds the Effect `Layer` that wires every adapter
 * (storage, LLM, terminal, presentation, telemetry, ...) behind core's
 * service tags, then runs a command's effect against it.
 */

import path from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { createAgentServiceLayer } from "@jazz/adapters/agent-service";
import { createConfigLayer, validateConfigFiles } from "@jazz/adapters/config";
import { formatResolvedConfig, resolveConfig } from "@jazz/adapters/config-resolved";
import { createFileSystemContextServiceLayer } from "@jazz/adapters/fs";
import { setConversationRetentionLimit } from "@jazz/adapters/history/conversation-history-service";
import { createJazzStateServiceLayer } from "@jazz/adapters/jazz-state";
import { createJobQueueServiceLayer } from "@jazz/adapters/job-queue-service";
import { createAISDKServiceLayer } from "@jazz/adapters/llm/ai-sdk-service";
import {
  createLoggerLayer,
  flushLogs,
  logDebug,
  logInfo,
  logWarning,
  setLogFormat,
  setLogLevel,
  setLogRetention,
} from "@jazz/adapters/logger";
import { createMCPServerManagerLayer } from "@jazz/adapters/mcp/mcp-server-manager";
import { createMemoryServiceLayer } from "@jazz/adapters/memory-service";
import { NotificationServiceLayer } from "@jazz/adapters/notification";
import { createOccupancyServiceLayer } from "@jazz/adapters/occupancy";
import { createPeerLedgerServiceLayer } from "@jazz/adapters/peers/ledger";
import { createPeerTokenServiceLayer } from "@jazz/adapters/peers/token";
import { createPersonaRegistryServiceLayer } from "@jazz/adapters/persona-registry-service";
import { createPersonaServiceLayer } from "@jazz/adapters/persona-service";
import {
  createPluginRegistryServiceLayer,
  createPluginRuntimeServiceLayer,
  PluginModuleLoader,
  PluginRegistryServiceImpl,
} from "@jazz/adapters/plugins";
import { createReminderServiceLayer } from "@jazz/adapters/reminder-service";
import { createSavedSecretsService } from "@jazz/adapters/secrets/saved-secrets";
import { createSkillRegistryServiceLayer } from "@jazz/adapters/skill-registry-service";
import { FileStorageService } from "@jazz/adapters/storage/file";
import { makeFileGoalStoreLayer } from "@jazz/adapters/storage/goal-store";
import { makeFileLoopStoreLayer } from "@jazz/adapters/storage/loop-store";
import { createTelemetryServiceLayer } from "@jazz/adapters/telemetry/telemetry-service";
import { createWakeTriggerServiceLayer } from "@jazz/adapters/wake-trigger-service";
import { createWorkflowRegistryServiceLayer } from "@jazz/adapters/workflow-registry-service";
import { createWorkspaceServiceLayer } from "@jazz/adapters/workspace-service";
import { createChatServiceLayer } from "@jazz/cli/chat-service-layer";
import { failEnvelope } from "@jazz/cli/helpers/json-output";
import { createPlainTerminalServiceLayer } from "@jazz/cli/plain-terminal";
import { CLIPresentationServiceLayer } from "@jazz/cli/presentation/cli-presentation-service";
import {
  decideFullscreen,
  type FullscreenEnvironment,
  type PlainReason,
  type TerminalInputCapabilities,
  type TerminalOutputCapabilities,
} from "@jazz/cli/ui/terminal-capabilities";
import { initializeTheme } from "@jazz/cli/ui/theme";
import { runThenFinishMemoryPasses } from "@jazz/core/agent/context/background-memory-passes";
import { createToolRegistrationLayer } from "@jazz/core/agent/tools/register-tools";
import { createToolRegistryLayer } from "@jazz/core/agent/tools/tool-registry";
import { AgentConfigServiceTag } from "@jazz/core/interfaces/agent-config";
import { CLIOptionsTag } from "@jazz/core/interfaces/cli-options";
import { LoggerServiceTag } from "@jazz/core/interfaces/logger";
import { MCPServerManagerTag } from "@jazz/core/interfaces/mcp-server";
import { SavedSecretsServiceTag } from "@jazz/core/interfaces/saved-secrets";
import { StorageServiceTag } from "@jazz/core/interfaces/storage";
import { TelemetryServiceTag } from "@jazz/core/interfaces/telemetry";
import { TerminalServiceTag } from "@jazz/core/interfaces/terminal";
import { handleError, isUserCancellation } from "@jazz/core/presentation/error-handler";
import { QuietPresentationServiceLayer } from "@jazz/core/presentation/quiet-presentation-service";
import { SkillsLive } from "@jazz/core/skills/skill-service";
import { InteractiveTerminalRequiredError, type JazzError } from "@jazz/core/types/errors";
import { getCurrentCommandName } from "@jazz/core/utils/current-command";
import { toError } from "@jazz/core/utils/errors";
import { getJazzHomeDirectory } from "@jazz/core/utils/paths";
import {
  killTrackedProcesses,
  SHUTDOWN_SIGNALS,
  SIGNAL_EXIT_CODE,
  type ShutdownSignal,
} from "@jazz/core/utils/process";
import { isOfflineMode } from "@jazz/core/utils/runtime";
import { resolveStorageDirectory } from "@jazz/core/utils/storage";
import { emitTelemetry } from "@jazz/core/utils/telemetry-emit";
import { SchedulerServiceLayer } from "@jazz/core/workflows/scheduler-service";
import { WorkflowsLive } from "@jazz/core/workflows/workflow-service";
import { Cause, Duration, Effect, Exit, FileSystem, Fiber, Layer, Option } from "effect";
import { reportStartupFailure } from "./startup-failure";
import { validateAgents } from "./validate-agents";

/**
 * How long exit waits for telemetry to reach its collector. A reachable collector answers in
 * milliseconds; an unreachable one would otherwise hold every exit for the exporter's 10s
 * timeout. Traces and logs left undelivered stay in the on-disk outbox for the next run.
 */
const TELEMETRY_SHUTDOWN_GRACE_MS = 1_500;

/** Config used to select terminal and presentation layers. Exported for testing. */
export interface PresentationConfig {
  readonly isQuiet: boolean;
  readonly usePlainTerminal: boolean;
  readonly useCLIPresentation: boolean;
  readonly useFullscreen: boolean;
  /** Why the alternate screen was refused; absent when it is used or was never offered. */
  readonly fullscreenDeclined?: PlainReason;
}

/**
 * Determine which terminal and presentation layers to use.
 * Pure and testable; createAppLayer uses this with process.env / process.stdout.
 */
interface EnvShape extends FullscreenEnvironment {
  readonly JAZZ_OUTPUT_MODE?: string;
  readonly JAZZ_NO_TUI?: string;
  readonly JAZZ_FULLSCREEN?: string;
}

/**
 * How a command says it is waiting on background learning at exit: on stderr, where every
 * command's chatter goes, so an unattended caller sees why it waits too; nowhere under
 * `--output quiet`, which promises no output beyond the result.
 */
export function memoryPassExitNoticeWriter(
  env: EnvShape = process.env as EnvShape,
  writeStderr: (line: string) => void = (line) => {
    process.stderr.write(line);
  },
): (notice: string) => Effect.Effect<void> {
  const quiet = env.JAZZ_OUTPUT_MODE === "quiet";
  return (notice) =>
    quiet
      ? Effect.void
      : Effect.sync(() => {
          writeStderr(`${notice}\n`);
        });
}

export function getPresentationConfig(
  env: EnvShape = process.env as EnvShape,
  stdout: TerminalOutputCapabilities = process.stdout,
  stdin: TerminalInputCapabilities = process.stdin,
  // Alternate screen is discarded on exit. Only a command that stays until the
  // user leaves should ask for it; print-and-return is the default.
  session = false,
): PresentationConfig {
  const isQuiet = env.JAZZ_OUTPUT_MODE === "quiet";
  const rawOutput = env.JAZZ_OUTPUT_MODE === "raw";
  // Two different opt-outs, one step apart. `--no-tui` means what it says and
  // what its help text promises: no terminal UI at all, so nothing ever renders
  // into stdout. `jazz run` and `jazz workflow --json` rely on exactly that to
  // keep their payload parseable. `JAZZ_FULLSCREEN=0` is the narrower one —
  // keep an interactive interface, just not the alternate screen.
  const requestNoTui = env.JAZZ_NO_TUI === "1";
  const requestLegacyTui = env.JAZZ_FULLSCREEN === "0" || env.JAZZ_FULLSCREEN === "false";
  const decision = decideFullscreen(
    { requestPlain: requestNoTui || requestLegacyTui || rawOutput || isQuiet },
    env,
    stdout,
    stdin,
  );
  // Plain output is for print-and-exit modes and for sessions without a
  // terminal. A real terminal that is only too limited for the alternate screen
  // (CI, TERM=dumb, a screen reader, a tiny window) keeps the classic Ink
  // interface, which still prompts; plain prompts cannot show a menu at all.
  const noTerminal = stdout.isTTY !== true || stdin.isTTY !== true;
  const usePlainOutput = rawOutput || requestNoTui || noTerminal;

  return {
    isQuiet,
    usePlainTerminal: isQuiet || usePlainOutput,
    useCLIPresentation: !isQuiet && usePlainOutput,
    useFullscreen: decision.fullscreen && !isQuiet && !rawOutput && session,
    ...(session && decision.reason !== undefined ? { fullscreenDeclined: decision.reason } : {}),
  };
}

/**
 * How long a hangup waits for the graceful stop before forcing the exit. Covers interrupting the
 * turn and saving its checkpoint, the telemetry flush (`TELEMETRY_SHUTDOWN_GRACE_MS`) and MCP
 * disconnects, with room to spare.
 */
export const HANGUP_SHUTDOWN_DEADLINE_MS = 10_000;

/** What a {@link ShutdownSignalTracker} does in the world, injected so tests can observe it. */
export interface ShutdownSignalEffects {
  readonly writeNotice: (message: string) => void;
  readonly requestShutdown: () => void;
  readonly reportStopped: (signal: ShutdownSignal) => void;
  readonly exit: (code: number) => void;
  /** Run `forceExit` after `delayMs` unless the process has exited by then. */
  readonly scheduleForcedExit: (delayMs: number, forceExit: () => void) => void;
}

/**
 * How a CLI command reacts to SIGINT, SIGTERM and SIGHUP.
 *
 * The first signal writes a notice to stderr and asks the command to stop
 * gracefully. A second one reports the stop and exits at once. Notices go to
 * stderr because stdout belongs to the command's output, which for
 * `jazz run --json` is exactly one envelope. The stop is reported at most once,
 * whichever path gets there first, and the exit code is 128 plus the first
 * signal's number (130 for SIGINT, 143 for SIGTERM, 129 for SIGHUP).
 *
 * SIGHUP means the terminal is gone. From then on nothing is written to it, and nobody is left to
 * send a second signal, so a hangup never forces the exit itself: it starts the graceful stop if
 * none is under way and forces the exit after {@link HANGUP_SHUTDOWN_DEADLINE_MS}. One closed
 * terminal can deliver several hangups (the shell forwards one, the kernel sends one, input
 * ends), and counting them as a second signal would skip the save. Without the deadline,
 * anything still holding the event loop (an MCP server, a socket, a timer) keeps the chat
 * running with no terminal, holding its conversation.
 */
export class ShutdownSignalTracker {
  private firstSignal: ShutdownSignal | undefined;
  private terminalGone = false;
  private reported = false;

  constructor(private readonly effects: ShutdownSignalEffects) {}

  handle(signal: ShutdownSignal): void {
    const firstSignal = this.firstSignal ?? signal;
    const isFirst = this.firstSignal === undefined;
    this.firstSignal = firstSignal;

    if (signal === "SIGHUP") {
      if (!this.terminalGone) {
        this.terminalGone = true;
        this.effects.scheduleForcedExit(HANGUP_SHUTDOWN_DEADLINE_MS, () =>
          this.forceExit(firstSignal),
        );
      }
      if (isFirst) {
        this.effects.requestShutdown();
      }
      return;
    }

    if (isFirst) {
      const label = signal === "SIGINT" ? "Ctrl+C" : signal;
      this.writeNotice(`\nReceived ${label}. Shutting down...\n`);
      this.effects.requestShutdown();
      return;
    }
    this.forceExit(firstSignal);
  }

  private writeNotice(message: string): void {
    if (!this.terminalGone) {
      this.effects.writeNotice(message);
    }
  }

  private forceExit(firstSignal: ShutdownSignal): void {
    this.writeNotice("\nForce exiting immediately. Some cleanup may be skipped.\n");
    this.reportStopped();
    this.effects.exit(SIGNAL_EXIT_CODE[firstSignal]);
  }

  /** Report that a signal stopped the command, once, if a signal arrived. */
  reportStopped(): void {
    if (this.firstSignal === undefined || this.reported) {
      return;
    }
    this.reported = true;
    this.effects.reportStopped(this.firstSignal);
  }

  /** The first shutdown signal received, if any. */
  received(): ShutdownSignal | undefined {
    return this.firstSignal;
  }

  /** Whether a signal stopped the command, as opposed to arriving after it finished. */
  stopped(): boolean {
    return this.reported;
  }
}

/**
 * How long the forced exit after a hangup waits for its warning to reach the log file. Bounded
 * so a stalled disk cannot hold the exit the deadline exists to guarantee.
 */
export const FORCED_EXIT_LOG_FLUSH_MS = 500;

/**
 * After `delayMs`, log that the graceful stop overran, give the log
 * {@link FORCED_EXIT_LOG_FLUSH_MS} to land, then run `forceExit`. The deadline timer is unref'd so
 * it never keeps an otherwise finished process alive.
 */
export function forceExitAfterDeadline(
  delayMs: number,
  forceExit: () => void,
  logging: { readonly warn: typeof logWarning; readonly flush: () => Promise<void> } = {
    warn: logWarning,
    flush: flushLogs,
  },
): void {
  setTimeout(() => {
    logging.warn("Graceful shutdown after the terminal hung up overran its deadline", {
      deadlineMs: delayMs,
    });
    const flushGrace = new Promise<void>((resolve) =>
      setTimeout(resolve, FORCED_EXIT_LOG_FLUSH_MS),
    );
    void Promise.race([logging.flush().catch(() => undefined), flushGrace]).finally(forceExit);
  }, delayMs).unref();
}

/** Where shutdown signals arrive: `process` in production. */
export interface ShutdownSignalSource {
  on(event: ShutdownSignal, listener: (signal: ShutdownSignal) => void): unknown;
  off(event: ShutdownSignal, listener: (signal: ShutdownSignal) => void): unknown;
}

/** The terminal's input stream: `process.stdin` in production. */
export interface TerminalInputSource {
  readonly isTTY?: boolean;
  once(event: "end", listener: () => void): unknown;
  off(event: "end", listener: () => void): unknown;
}

/**
 * Route shutdown signals to `onShutdown`, and, for a session on a terminal, the end of terminal
 * input as a SIGHUP. macOS revokes the terminal of a shell that died without this process ever
 * receiving SIGHUP, and the input simply ends. Raw-mode input never ends otherwise: Ctrl+D
 * arrives as a key. Returns the function that removes every listener it added.
 */
export function installShutdownTriggers(
  sources: { readonly signals: ShutdownSignalSource; readonly terminalInput: TerminalInputSource },
  options: { readonly session: boolean },
  onShutdown: (signal: ShutdownSignal) => void,
): () => void {
  const onSignal = (signal: ShutdownSignal): void => {
    if (signal === "SIGHUP") {
      logInfo("Terminal hung up; shutting down");
    }
    onShutdown(signal);
  };
  const onTerminalInputEnded = (): void => {
    logInfo("Terminal input ended; shutting down as for a hangup");
    onShutdown("SIGHUP");
  };
  const watchTerminalInput = options.session && sources.terminalInput.isTTY === true;

  for (const signal of SHUTDOWN_SIGNALS) {
    sources.signals.on(signal, onSignal);
  }
  if (watchTerminalInput) {
    sources.terminalInput.once("end", onTerminalInputEnded);
  }
  logDebug("Shutdown triggers installed", {
    signals: SHUTDOWN_SIGNALS.join(","),
    watchTerminalInput,
  });

  return () => {
    for (const signal of SHUTDOWN_SIGNALS) {
      sources.signals.off(signal, onSignal);
    }
    sources.terminalInput.off("end", onTerminalInputEnded);
  };
}

/** Exit code for a command that needs a terminal it was not given. */
export const EXIT_CODE_NEEDS_TERMINAL = 2;

/**
 * The process exit code for a command whose effect failed. A failure never
 * exits 0 (CI relies on the exit code), except Ctrl+C during a prompt, which is
 * a cancellation and leaves the exit code alone. An interactive command started
 * without a terminal exits 2, so a script can tell it apart from a failed run.
 */
export function exitCodeForFailure(error: JazzError | Error): number | undefined {
  if (isUserCancellation(error)) {
    return undefined;
  }
  if (error instanceof InteractiveTerminalRequiredError) {
    return EXIT_CODE_NEEDS_TERMINAL;
  }
  return 1;
}

/**
 * Configuration options for creating the application layer
 */
export interface AppLayerConfig {
  /**
   * Enable verbose logging
   */
  verbose?: boolean | undefined;

  /**
   * Enable debug logging
   */
  debug?: boolean | undefined;

  /**
   * Optional path to configuration file
   */
  configPath?: string | undefined;
}

/** Which interface a presentation config draws, as the startup log line names it. */
function interfaceName(config: PresentationConfig): "quiet" | "plain" | "fullscreen" | "ink" {
  if (config.isQuiet) {
    return "quiet";
  }
  if (config.usePlainTerminal) {
    return "plain";
  }
  return config.useFullscreen ? "fullscreen" : "ink";
}

/** The terminal and presentation services, chosen from the environment and the attached terminal. */
function createConsoleLayers(session: boolean) {
  const presentationConfig = getPresentationConfig(
    process.env as EnvShape,
    process.stdout,
    process.stdin,
    session,
  );
  logInfo("Interface selected", {
    interface: interfaceName(presentationConfig),
    session,
    fullscreenDeclined: presentationConfig.fullscreenDeclined ?? null,
    stdoutIsTTY: process.stdout.isTTY === true,
    stdinIsTTY: process.stdin.isTTY === true,
  });

  const terminalLayer = presentationConfig.usePlainTerminal
    ? createPlainTerminalServiceLayer()
    : Layer.unwrap(
        Effect.promise(() => import("@jazz/cli/terminal")).pipe(
          Effect.map((terminal) =>
            terminal.createTerminalServiceLayer({ fullscreen: presentationConfig.useFullscreen }),
          ),
        ),
      );

  // isQuiet: no output. useCLIPresentation: CLI (plain stdout). else: Ink UI, loaded only then.
  const presentationLayer = presentationConfig.isQuiet
    ? QuietPresentationServiceLayer
    : presentationConfig.useCLIPresentation
      ? CLIPresentationServiceLayer
      : Layer.unwrap(
          Effect.promise(() => import("@jazz/cli/presentation/ink-presentation-service")).pipe(
            Effect.map((presentation) => presentation.InkPresentationServiceLayer),
          ),
        ).pipe(Layer.provide(NotificationServiceLayer));

  return { terminalLayer, presentationLayer };
}

/**
 * Only the services a command needs to talk to the person: logger, terminal and presentation.
 * Building it never loads config, so the keyring holding config secrets is never read.
 */
function createConsoleLayer(options: { readonly session?: boolean } = {}) {
  const { terminalLayer, presentationLayer } = createConsoleLayers(options.session === true);
  return Layer.mergeAll(
    createLoggerLayer(),
    terminalLayer,
    presentationLayer,
    NotificationServiceLayer,
  );
}

/**
 * Create the application layer with all required services
 *
 * Composes all service layers including file system, configuration, logging,
 * storage, LLM, tool registry, and agent services. This layer provides
 * all dependencies needed by the CLI commands.
 *
 * @param config - Configuration options for the application layer
 * @returns A complete Effect layer containing all application services
 *
 */

export function createAppLayer(
  config: AppLayerConfig = {},
  options: { readonly session?: boolean } = {},
) {
  const { debug, configPath } = config;
  const fileSystemLayer = NodeFileSystem.layer;
  const configLayer = createConfigLayer(debug, configPath).pipe(Layer.provide(fileSystemLayer));
  const jazzStateLayer = createJazzStateServiceLayer();
  const occupancyLayer = createOccupancyServiceLayer();
  const loggerLayer = createLoggerLayer();

  const logFormatLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const config = yield* AgentConfigServiceTag;
      const appConfig = yield* config.appConfig;
      const format = appConfig.logging?.format ?? "plain";
      const level = appConfig.logging?.level ?? "info";
      setLogFormat(format);
      setLogLevel(level);
      setLogRetention({
        retentionDays: appConfig.logging?.retentionDays,
        maxTotalSizeMB: appConfig.logging?.maxTotalSizeMB,
      });
      setConversationRetentionLimit(appConfig.history?.maxConversationsPerAgent);
      initializeTheme({
        ...(appConfig.ui?.theme === undefined ? {} : { configured: appConfig.ui.theme }),
        ...(appConfig.ui?.canvas === undefined ? {} : { canvas: appConfig.ui.canvas }),
        themesDirectory: path.join(getJazzHomeDirectory(), "themes"),
      });
    }),
  ).pipe(Layer.provide(configLayer));

  const { terminalLayer, presentationLayer } = createConsoleLayers(options.session === true);

  const storageLayer = Layer.effect(
    StorageServiceTag,
    Effect.gen(function* () {
      const config = yield* AgentConfigServiceTag;
      const { storage } = yield* config.appConfig;
      const basePath = resolveStorageDirectory(storage);
      const fs = yield* FileSystem.FileSystem;
      return new FileStorageService(basePath, fs);
    }),
  ).pipe(Layer.provide(fileSystemLayer), Layer.provide(configLayer));

  const llmLayer = createAISDKServiceLayer().pipe(
    Layer.provide(configLayer),
    Layer.provide(loggerLayer),
  );
  const toolRegistryLayer = createToolRegistryLayer();

  const shellLayer = createFileSystemContextServiceLayer().pipe(Layer.provide(fileSystemLayer));

  const mcpServerManagerLayer = createMCPServerManagerLayer()
    .pipe(Layer.provide(loggerLayer))
    .pipe(Layer.provide(configLayer));

  const toolRegistrationLayer = createToolRegistrationLayer().pipe(
    Layer.provide(toolRegistryLayer),
  );

  const telemetryLayer = createTelemetryServiceLayer().pipe(
    Layer.provide(configLayer),
    Layer.provide(loggerLayer),
  );

  const agentLayer = createAgentServiceLayer().pipe(Layer.provide(storageLayer));
  const personaLayer = createPersonaServiceLayer();
  const personaRegistryLayer = createPersonaRegistryServiceLayer();
  const pluginLoaderRef: { current?: PluginModuleLoader } = {};
  const pluginLifecycle = new PluginRegistryServiceImpl({
    pluginDirectory: path.join(getJazzHomeDirectory(), "plugins"),
    hasLoadedDigest: (digest) => pluginLoaderRef.current?.hasLoadedDigest(digest) === true,
  });
  const pluginLoader = new PluginModuleLoader({
    stateStore: pluginLifecycle.stateStore,
    installer: pluginLifecycle.installer,
  });
  pluginLoaderRef.current = pluginLoader;
  const pluginRegistryLayer = createPluginRegistryServiceLayer(pluginLifecycle);
  const pluginRuntimeLayer = createPluginRuntimeServiceLayer({
    loader: pluginLoader,
    secrets: pluginLifecycle.secrets,
  });
  const workflowRegistryLayer = createWorkflowRegistryServiceLayer();
  const skillRegistryLayer = createSkillRegistryServiceLayer();
  const memoryServiceLayer = createMemoryServiceLayer();
  const workspaceServiceLayer = createWorkspaceServiceLayer().pipe(Layer.provide(configLayer));
  const reminderServiceLayer = createReminderServiceLayer();
  const goalStoreLayer = makeFileGoalStoreLayer();
  const loopStoreLayer = makeFileLoopStoreLayer();
  const wakeTriggerServiceLayer = createWakeTriggerServiceLayer();
  const jobQueueServiceLayer = createJobQueueServiceLayer();
  const peerLedgerServiceLayer = createPeerLedgerServiceLayer();
  const peerTokenServiceLayer = createPeerTokenServiceLayer();
  const savedSecretsLayer = Layer.sync(SavedSecretsServiceTag, () => createSavedSecretsService());

  const chatLayer = createChatServiceLayer(configPath);

  // Create a complete layer by providing all dependencies
  return Layer.mergeAll(
    fileSystemLayer,
    configLayer,
    loggerLayer,
    logFormatLayer,
    terminalLayer,
    storageLayer,
    jazzStateLayer,
    occupancyLayer,
    llmLayer,
    toolRegistryLayer,
    shellLayer,
    mcpServerManagerLayer,
    toolRegistrationLayer,
    agentLayer,
    personaLayer,
    personaRegistryLayer,
    pluginRegistryLayer,
    pluginRuntimeLayer,
    workflowRegistryLayer,
    skillRegistryLayer,
    memoryServiceLayer,
    workspaceServiceLayer,
    reminderServiceLayer,
    goalStoreLayer,
    loopStoreLayer,
    wakeTriggerServiceLayer,
    jobQueueServiceLayer,
    peerLedgerServiceLayer,
    peerTokenServiceLayer,
    savedSecretsLayer,
    chatLayer,
    telemetryLayer,
    presentationLayer,
    NotificationServiceLayer,
    SkillsLive.layer,
    WorkflowsLive.layer,
    SchedulerServiceLayer,
  );
}

/**
 * Run a CLI effect with graceful shutdown handling for termination signals.
 *
 * This ensures Ctrl+C / SIGTERM interruptions trigger fiber interruption so that
 * Effect finalizers run before the process exits.
 *
 * @param effect - The Effect to run
 * @param config - Configuration options for the application layer
 */
/**
 * Record the outcome of the CLI command that just finished.
 *
 * Only the command path is recorded — arguments and option values are omitted
 * because they routinely carry prompts and file paths.
 */
function emitCommandExecuted(
  exit: Exit.Exit<void, unknown>,
  durationMs: number,
): Effect.Effect<void> {
  const command = getCurrentCommandName();
  if (command === undefined) {
    return Effect.void;
  }

  return emitTelemetry((telemetry) =>
    telemetry.recordCommandExecuted({
      command,
      durationMs,
      success: Exit.isSuccess(exit),
    }),
  );
}

export function runCliEffect<R, E extends JazzError | Error>(
  effect: Effect.Effect<void, E, R>,
  config: AppLayerConfig = {},
  options: {
    /**
     * Skip scheduled workflow catch-up on startup.
     *
     * This is intended for `jazz workflow run`, so that manually running a workflow
     * doesn't also trigger catch-up execution for scheduled workflows.
     */
    readonly skipCatchUp?: boolean | undefined;
    /**
     * Skip the periodic "update available" notice on startup.
     *
     * Intended for machine-readable commands like `jazz run`, where the notice
     * box would otherwise corrupt the clean stdout payload.
     */
    readonly skipUpdateCheck?: boolean | undefined;
    /**
     * This command lives until the user leaves (chat, wizard, editor).
     * Print-and-exit commands must not set this — the alternate screen would
     * restore the previous buffer and the output would vanish.
     */
    readonly session?: boolean | undefined;
    /**
     * Called at most once when a shutdown signal stops the command before it
     * finished: after the command is interrupted, or just before the forced
     * exit on a second signal. `jazz run --json` uses it to print its one
     * failure envelope.
     */
    readonly onStoppedBySignal?: ((signal: ShutdownSignal) => void) | undefined;
    /** Report failure before the application layer exists using the command's envelope. */
    readonly onStartupFailure?: ((message: string) => void) | undefined;
    /**
     * `"console"` provides only the logger, terminal and presentation services, and skips the
     * workflow catch-up and update notice that need config. For commands that use nothing else,
     * so they never load config or read the keyring.
     */
    readonly services?: "app" | "console" | undefined;
  } = {},
): void {
  const consoleOnly = options.services === "console";
  const cliOptionsLayer = Layer.succeed(CLIOptionsTag, {
    verbose: config.verbose,
    debug: config.debug,
    configPath: config.configPath,
  });

  const requestShutdownRef: { current: (() => void) | null } = { current: null };
  const shutdownSignals = new ShutdownSignalTracker({
    writeNotice: (message) => process.stderr.write(message),
    requestShutdown: () => requestShutdownRef.current?.(),
    reportStopped: (signal) => options.onStoppedBySignal?.(signal),
    exit: (code) => {
      killTrackedProcesses();
      process.exit(code);
    },
    scheduleForcedExit: (delayMs, forceExit) => {
      forceExitAfterDeadline(delayMs, forceExit);
    },
  });

  const program = Effect.gen(function* () {
    const commandStartedAt = Date.now();
    const shouldSkipCatchUp =
      process.env["JAZZ_DISABLE_CATCH_UP"] === "1" || options.skipCatchUp === true || consoleOnly;

    if (!shouldSkipCatchUp) {
      // Interactive prompt for catch-up - asks user if they want to run missed workflows
      // Runs selected workflows in background, then continues with the original command
      const { promptInteractiveCatchUp } = yield* Effect.promise(
        () => import("@jazz/cli/catch-up-prompt"),
      );
      yield* promptInteractiveCatchUp();

      // Surface scheduled workflows whose most recent run ended in failure
      // (agent missing, quota exceeded, network error, etc.). One-shot info
      // line — does not block the command.
      const { promptFailedRunsWarning } = yield* Effect.promise(
        () => import("@jazz/cli/failed-run-prompt"),
      );
      yield* promptFailedRunsWarning();
    }

    const shouldSkipUpdateCheck =
      process.env["JAZZ_DISABLE_UPDATE_CHECK"] === "1" ||
      isOfflineMode() ||
      options.skipUpdateCheck === true ||
      consoleOnly;
    const startupCheck = shouldSkipUpdateCheck
      ? Effect.void
      : Effect.promise(() => import("@jazz/cli/auto-update")).pipe(
          Effect.flatMap((update) => update.autoCheckForUpdate()),
        );
    // Compaction's memory pass runs detached from the run that compacted; it is awaited here,
    // inside the command's fiber, while services are still up.
    const fiber = yield* Effect.forkChild(
      runThenFinishMemoryPasses(
        startupCheck.pipe(Effect.andThen(effect)),
        memoryPassExitNoticeWriter(),
      ),
    );
    // Interrupt must run in this runtime, so the Node signal handler only requests it.
    type ShutdownRequest = { _tag: "request" };

    yield* Effect.acquireRelease(
      Effect.sync(() =>
        installShutdownTriggers(
          { signals: process, terminalInput: process.stdin },
          { session: options.session === true },
          (signal) => shutdownSignals.handle(signal),
        ),
      ),
      (release) => Effect.sync(release),
    );

    const shutdownRequest = Effect.callback<ShutdownRequest>((resume) => {
      requestShutdownRef.current = () => {
        requestShutdownRef.current = null;
        resume(Effect.succeed({ _tag: "request" }));
      };
      return Effect.sync(() => {
        requestShutdownRef.current = null;
      });
    });

    const exit = yield* Effect.race(
      Fiber.await(fiber).pipe(Effect.map((exit) => ({ _tag: "exit" as const, exit }))),
      shutdownRequest.pipe(Effect.map((req) => ({ _tag: "signal" as const, req }))),
    )
      .pipe(
        Effect.flatMap((result) =>
          result._tag === "signal"
            ? Fiber.interrupt(fiber).pipe(
                Effect.andThen(Fiber.await(fiber)),
                Effect.map((exit) => ({ _tag: "exit" as const, exit })),
              )
            : Effect.succeed(result),
        ),
      )
      .pipe(Effect.map((result) => result.exit));

    yield* emitCommandExecuted(exit, Date.now() - commandStartedAt);

    // Register cleanup for MCP server connections and telemetry flush
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        // Clear session id so shutdown logs go to the default log, not a workflow/catch-up session log
        const logger = yield* Effect.serviceOption(LoggerServiceTag);
        if (Option.isSome(logger)) {
          yield* logger.value.clearLogGroup();
        }

        // Stop sampling and deliver buffered telemetry, beside disconnecting MCP servers.
        const telemetry = yield* Effect.serviceOption(TelemetryServiceTag);
        const mcpManager = yield* Effect.serviceOption(MCPServerManagerTag);
        yield* Effect.all(
          [
            Option.isSome(telemetry)
              ? telemetry.value.shutdown().pipe(
                  Effect.timeout(Duration.millis(TELEMETRY_SHUTDOWN_GRACE_MS)),
                  Effect.catch((error) =>
                    Effect.sync(() =>
                      logWarning("Telemetry shutdown did not finish; buffered data dropped", {
                        graceMs: TELEMETRY_SHUTDOWN_GRACE_MS,
                        errorName: toError(error).name,
                        error: toError(error).message,
                      }),
                    ),
                  ),
                )
              : Effect.void,
            Option.isSome(mcpManager)
              ? mcpManager.value.disconnectAllServers().pipe(
                  Effect.catch((error) =>
                    Effect.sync(() =>
                      logWarning("MCP servers did not disconnect cleanly at shutdown", {
                        errorName: toError(error).name,
                        error: toError(error).message,
                      }),
                    ),
                  ),
                )
              : Effect.void,
          ],
          { concurrency: "unbounded", discard: true },
        );

        yield* Effect.promise(flushLogs);
      }),
    );

    // Unmount Ink so the process can exit (Ink keeps stdin open otherwise).
    // Delay briefly so Ink can flush the last frame to stdout before we unmount.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const terminal = yield* Effect.serviceOption(TerminalServiceTag);
        if (Option.isSome(terminal) && terminal.value.cleanup) {
          yield* Effect.delay(
            Effect.sync(() => terminal.value.cleanup!()),
            Duration.millis(100),
          );
        }
      }),
    );

    if (Exit.isFailure(exit)) {
      if (Cause.hasInterrupts(exit.cause)) {
        shutdownSignals.reportStopped();
        return;
      }

      const maybeError = Cause.findErrorOption(exit.cause);
      if (Option.isSome(maybeError)) {
        yield* handleError(maybeError.value);
        const failureExitCode = exitCodeForFailure(maybeError.value);
        if (failureExitCode !== undefined) {
          process.exitCode = failureExitCode;
        }
        return;
      }

      yield* handleError(new Error(Cause.pretty(exit.cause)));
      process.exitCode = 1;
      return;
    }
  });

  const managedEffect = program.pipe(
    Effect.provide(
      Layer.mergeAll(
        consoleOnly
          ? createConsoleLayer({ session: options.session === true })
          : createAppLayer(config, { session: options.session === true }),
        cliOptionsLayer,
      ),
    ),
    Effect.scoped,
    Effect.catch((error) => reportStartupFailure(error, options.onStartupFailure)),
  ) as Effect.Effect<void, never, never>;

  void Effect.runPromise(managedEffect).finally(() => {
    const received = shutdownSignals.received();
    if (received !== undefined) {
      process.exit(
        shutdownSignals.stopped() ? SIGNAL_EXIT_CODE[received] : (process.exitCode ?? 0),
      );
    }
  });
}

/**
 * Print the effective configuration with the layer each key came from. Like validation it skips
 * the app layer, so it runs with no keyring access, daemon, network or provider credentials, and
 * still explains a broken file by naming it and the key.
 */
export async function runConfigResolved(options: {
  readonly configPath?: string | undefined;
  readonly debug?: boolean | undefined;
  readonly json: boolean;
}): Promise<void> {
  const exit = await Effect.runPromiseExit(
    resolveConfig({ configPath: options.configPath, debug: options.debug === true }).pipe(
      Effect.provide(NodeFileSystem.layer),
    ),
  );
  if (Exit.isSuccess(exit)) {
    process.stdout.write(
      options.json
        ? `${JSON.stringify({ ok: true, ...exit.value })}\n`
        : formatResolvedConfig(exit.value),
    );
    return;
  }
  const failure = Cause.findErrorOption(exit.cause);
  failEnvelope(
    options.json,
    Option.isSome(failure) ? failure.value.message : Cause.pretty(exit.cause),
  );
}

/**
 * Run config validation without building the app layer, which may itself be blocked by the
 * invalid file this recovery command is meant to diagnose.
 */
export async function runConfigValidation(configPath?: string): Promise<void> {
  const exit = await Effect.runPromiseExit(
    validateConfigFiles(configPath).pipe(Effect.provide(NodeFileSystem.layer)),
  );
  if (Exit.isSuccess(exit)) {
    const detail =
      exit.value.paths.length === 0 ? "No configuration files found." : exit.value.paths.join(", ");
    console.log(`Configuration is valid. ${detail}`);
    const agents = await Effect.runPromise(validateAgents(exit.value.storageDirectory));
    for (const warning of agents.warnings) {
      console.error(`warning: ${warning}`);
    }
    if (agents.errors.length > 0) {
      console.error(`Agents have problems (${agents.errors.length}):`);
      for (const error of agents.errors) {
        console.error(`  ${error}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log(`Agents are valid (${agents.agentCount} checked).`);
    return;
  }

  const failure = Cause.findErrorOption(exit.cause);
  console.error(Option.isSome(failure) ? failure.value.message : Cause.pretty(exit.cause));
  process.exitCode = 1;
}
