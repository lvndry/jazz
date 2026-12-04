/**
 * Implements `MCPServerManager`: connects to configured MCP servers over stdio or HTTP,
 * discovers their tools/prompts/resources, and proxies calls with retry and error mapping.
 */

import type { AgentConfigService } from "@jazz/core/interfaces/agent-config";
import { AgentConfigServiceTag } from "@jazz/core/interfaces/agent-config";
import type { LoggerService } from "@jazz/core/interfaces/logger";
import { LoggerServiceTag } from "@jazz/core/interfaces/logger";
import type {
  ElicitationHandler,
  MCPServerConfig,
  MCPServerManager,
  MCPTransport,
  MCPTransportType,
  ProgressReporter,
  ToolsChangedHandler,
} from "@jazz/core/interfaces/mcp-server";
import { isHttpConfig, isStdioConfig, MCPServerManagerTag } from "@jazz/core/interfaces/mcp-server";
import {
  MCPConnectionError,
  MCPDisconnectionError,
  MCPPromptError,
  MCPResourceError,
  MCPToolDiscoveryError,
  MCPToolExecutionError,
} from "@jazz/core/types/errors";
import type {
  MCPElicitationRequest,
  MCPElicitationResponse,
  MCPJSONSchema,
  MCPPrompt,
  MCPPromptResult,
  MCPResource,
  MCPResourceContent,
  MCPResourceTemplate,
  MCPServerCapabilities,
  MCPTool,
  MCPToolResult,
} from "@jazz/core/types/mcp";
import { createSanitizedEnv } from "@jazz/core/utils/env";
import { toError } from "@jazz/core/utils/errors";
import { retryWithBackoff } from "@jazz/core/utils/mcp";
import type {
  Client,
  StreamableHTTPClientTransport,
  Transport,
} from "@modelcontextprotocol/client";
import type { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Effect, Layer } from "effect";
import packageJson from "../../../../package.json";
import { toElicitationFields } from "./elicitation-schema";
import { createStoredTokenProvider, InteractiveAuthRequiredError } from "./oauth";

/** The MCP client SDK pieces a connection needs. */
interface McpClientSdk {
  readonly Client: typeof Client;
  readonly StreamableHTTPClientTransport: typeof StreamableHTTPClientTransport;
  readonly StdioClientTransport: typeof StdioClientTransport;
}

/** The MCP client SDK, loaded on the first connection instead of at startup. */
async function loadMcpClientSdk(): Promise<McpClientSdk> {
  const [client, stdio] = await Promise.all([
    import("@modelcontextprotocol/client"),
    import("@modelcontextprotocol/client/stdio"),
  ]);
  return {
    Client: client.Client,
    StreamableHTTPClientTransport: client.StreamableHTTPClientTransport,
    StdioClientTransport: stdio.StdioClientTransport,
  };
}

/**
 * Ceiling on a single connect attempt.
 *
 * A stdio server that spawns but never answers `initialize` would otherwise
 * hang the first tool call forever — the child process is alive, so nothing
 * below this layer ever times out.
 */
const CONNECT_TIMEOUT_MS = 30_000;

/** Ceiling on one `tools/call`. Servers reach networks; they can stall. */
const CALL_TIMEOUT_MS = 120_000;

/** Guard against a server paginating `tools/list` without end. */
const MAX_LIST_PAGES = 50;

/** Retries after a failed connect attempt, for faults {@link isRetryableConnectError} accepts. */
const CONNECT_MAX_RETRIES = 3;

/** A `tools/call` that outlived {@link CALL_TIMEOUT_MS}. */
class McpCallTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Tool call exceeded ${timeoutMs}ms`);
    this.name = "McpCallTimeoutError";
  }
}

/** A server that spawned or answered but never finished `initialize` in time. */
class McpHandshakeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Server did not complete the MCP handshake within ${timeoutMs}ms`);
    this.name = "McpHandshakeTimeoutError";
  }
}

/**
 * Whether a failed connect attempt is worth another. An unauthorized server answers the same
 * way every time and a missing binary never appears mid-retry; only transient transport faults
 * are worth the backoff.
 */
function isRetryableConnectError(error: unknown): boolean {
  if (error instanceof InteractiveAuthRequiredError) {
    return false;
  }
  const errorMessage = toError(error).message;
  if (/\b(401|403|ENOENT|EACCES)\b/.test(errorMessage)) {
    return false;
  }
  return (
    errorMessage.includes("ECONNREFUSED") ||
    errorMessage.includes("ECONNRESET") ||
    errorMessage.includes("ETIMEDOUT") ||
    errorMessage.includes("socket hang up")
  );
}

/** Message patterns {@link connectFailureReason} maps to a log enum, first match wins. */
const CONNECT_FAILURE_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\b(401|403)\b/, "unauthorized"],
  [/\bENOENT\b/, "command_not_found"],
  [/\bEACCES\b/, "permission_denied"],
  [/ECONNREFUSED/, "connection_refused"],
  [/ECONNRESET|socket hang up/, "connection_reset"],
  [/ETIMEDOUT/, "network_timeout"],
];

/**
 * A connect failure as a stable enum for logs. The error message itself stays out of the log:
 * it can carry the server URL, its query string, or the server's own output.
 */
function connectFailureReason(error: unknown): string {
  if (error instanceof InteractiveAuthRequiredError) {
    return "auth_required";
  }
  if (error instanceof McpHandshakeTimeoutError) {
    return "handshake_timeout";
  }
  const errorMessage = toError(error).message;
  return CONNECT_FAILURE_PATTERNS.find(([pattern]) => pattern.test(errorMessage))?.[1] ?? "other";
}

/** Narrow an SDK tool definition to the fields Jazz reads. */
function toMCPTool(tool: {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?:
    | {
        readOnlyHint?: boolean | undefined;
        destructiveHint?: boolean | undefined;
        idempotentHint?: boolean | undefined;
        openWorldHint?: boolean | undefined;
      }
    | undefined;
}): MCPTool {
  return {
    name: tool.name,
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema as MCPJSONSchema } : {}),
    ...(tool.outputSchema !== undefined
      ? { outputSchema: tool.outputSchema as MCPJSONSchema }
      : {}),
    ...(tool.annotations !== undefined
      ? {
          annotations: {
            readOnlyHint: tool.annotations.readOnlyHint,
            destructiveHint: tool.annotations.destructiveHint,
            idempotentHint: tool.annotations.idempotentHint,
            openWorldHint: tool.annotations.openWorldHint,
          },
        }
      : {}),
  };
}

interface Connection {
  readonly serverName: string;
  readonly client: Client;
  readonly transport: MCPTransport;
  readonly transportType: MCPTransportType;
  readonly capabilities: MCPServerCapabilities | undefined;
  /** Which protocol era the connection negotiated: "modern" is 2026-07-28. */
  readonly protocolEra: string | undefined;
  /** What the server returned as `instructions` at initialize. */
  readonly instructions: string | undefined;
}

/**
 * MCP Server Manager implementation
 *
 * Speaks to servers through the reference `Client` from
 * `@modelcontextprotocol/sdk` rather than a wrapper, which is what makes tool
 * annotations, prompts, and list-changed notifications reachable.
 */
export class MCPServerManagerImpl implements MCPServerManager {
  private connections: Map<string, Connection>;
  private toolsChangedHandlers: Set<ToolsChangedHandler>;
  private logger: LoggerService;
  /**
   * Set by whichever surface can actually put a question to a person. Left
   * unset on bridges and scheduled runs, where the correct answer to an
   * elicitation is to decline rather than to block forever.
   */
  private elicitationHandler: ElicitationHandler | undefined;

  constructor(logger: LoggerService) {
    this.connections = new Map();
    this.toolsChangedHandlers = new Set();
    this.logger = logger;
    this.elicitationHandler = undefined;
  }

  private buildTransport(
    config: MCPServerConfig,
    sdk: McpClientSdk,
  ): {
    transport: MCPTransport;
    transportType: MCPTransportType;
  } {
    if (isHttpConfig(config)) {
      const options: ConstructorParameters<typeof StreamableHTTPClientTransport>[1] = {};

      if (config.headers) {
        options.requestInit = { headers: config.headers };
      } else {
        // Static headers are the user saying "authenticate this way"; only fall
        // back to OAuth when they have not.
        options.authProvider = createStoredTokenProvider(config.name, config.url);
      }

      if (config.conversationId) {
        options.sessionId = config.conversationId;
      }

      return {
        transport: new sdk.StreamableHTTPClientTransport(new URL(config.url), options),
        transportType: "http",
      };
    }

    const sanitizedEnv = createSanitizedEnv(config.env || {});

    return {
      transport: new sdk.StdioClientTransport({
        command: config.command,
        args: [...(config.args ?? [])],
        env: sanitizedEnv as Record<string, string>,
      }),
      transportType: "stdio",
    };
  }

  /**
   * Build a fresh MCP client wired up for one server, with request/notification
   * handlers registered.
   *
   * Called once per connection attempt rather than once per `connectServer` call: a
   * retried attempt gets its own client instance instead of reusing one whose internal
   * state may have been left half-initialized by the attempt that just failed.
   */
  private buildClient(config: MCPServerConfig, sdk: McpClientSdk): Client {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    const client = new sdk.Client(
      { name: "jazz", version: packageJson.version },
      {
        // Roots isn't declared: tools already take directories as parameters.
        // `elicitation` is advertised even for surfaces with no one to ask —
        // declining is a valid answer, and one handler covers every server.
        capabilities: { elicitation: {} },
        // Negotiates whichever protocol version the server speaks.
        versionNegotiation: { mode: "auto" },
        // The SDK re-lists tools on its own and hands back the new items, so
        // nothing here needs to re-fetch by hand.
        listChanged: {
          tools: {
            onChanged: (error, items) => {
              if (error) {
                void Effect.runPromise(
                  manager.logger
                    .warn("MCP tool list refresh failed after a change notification", {
                      serverName: config.name,
                      errorName: error.name,
                    })
                    .pipe(Effect.catchCause(() => Effect.void)),
                );
                return;
              }
              Effect.runFork(
                manager.logger.info("MCP tool list changed", {
                  serverName: config.name,
                  ...(items === null ? { refreshDisabled: true } : { toolCount: items.length }),
                  subscriberCount: manager.toolsChangedHandlers.size,
                }),
              );
              manager.handleToolsChanged(config.name, items);
            },
          },
        },
      },
    );

    // v2 registers handlers by method name rather than by schema.
    client.setRequestHandler("elicitation/create", (request) =>
      manager.handleElicitation(config.name, request.params),
    );

    return client;
  }

  /** Best-effort close of a client that will never become a stored connection. */
  private closeQuietly(client: Client): Effect.Effect<void, never> {
    return Effect.tryPromise({ try: () => client.close(), catch: () => undefined }).pipe(
      Effect.catch(() => Effect.void),
    );
  }

  /**
   * Fan a server's new tool list out to subscribers.
   *
   * `items` is null only when auto-refresh is disabled, which Jazz does not do;
   * it is still guarded so a change never turns into an empty tool list.
   */
  private handleToolsChanged(
    serverName: string,
    items:
      | readonly {
          name: string;
          title?: string | undefined;
          description?: string | undefined;
          inputSchema?: unknown;
          outputSchema?: unknown;
          annotations?:
            | {
                readOnlyHint?: boolean | undefined;
                destructiveHint?: boolean | undefined;
                idempotentHint?: boolean | undefined;
                openWorldHint?: boolean | undefined;
              }
            | undefined;
        }[]
      | null,
  ): void {
    if (items === null || this.toolsChangedHandlers.size === 0) {
      return;
    }

    const tools = items.map(toMCPTool);
    for (const handler of this.toolsChangedHandlers) {
      try {
        handler(serverName, tools);
      } catch (error) {
        // One bad subscriber must not stop the others.
        Effect.runFork(
          this.logger.warn("MCP tool list subscriber failed", {
            serverName,
            errorName: error instanceof Error ? error.name : typeof error,
          }),
        );
      }
    }
  }

  connectServer(config: MCPServerConfig): Effect.Effect<void, MCPConnectionError, LoggerService> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const serverName = config.name;
      const transportKind: MCPTransportType = isHttpConfig(config) ? "http" : "stdio";
      if (manager.connections.has(serverName)) {
        yield* manager.logger.debug("MCP server already connected", { serverName });
        return;
      }

      const connectStartedAt = Date.now();
      let attempts = 0;
      yield* manager.logger.debug("MCP connection started", {
        serverName,
        transportType: transportKind,
      });

      /**
       * One connection attempt: fresh transport and client, so a retry never reuses a
       * failed attempt's half-initialized state. `closeQuietly` runs on any non-success
       * exit — failure, timeout, or interruption — via `onExit`, which Effect guarantees
       * to run even when the fiber is interrupted mid-await; a `tapCause` here would
       * not, since interrupting a suspended `Promise` with no cancellation hook bypasses
       * the composed continuation entirely.
       */
      const attemptConnect: Effect.Effect<
        { client: Client; transport: MCPTransport; transportType: MCPTransportType },
        Error
      > = Effect.gen(function* () {
        const sdk = yield* Effect.promise(loadMcpClientSdk);
        const { transport, transportType } = manager.buildTransport(config, sdk);
        const client = manager.buildClient(config, sdk);

        yield* Effect.tryPromise({
          try: () => client.connect(transport as Transport),
          catch: toError,
        }).pipe(
          Effect.timeoutOrElse({
            duration: `${CONNECT_TIMEOUT_MS} millis`,
            orElse: () => Effect.fail(new McpHandshakeTimeoutError(CONNECT_TIMEOUT_MS)),
          }),
          Effect.onExit((exit) =>
            exit._tag === "Failure" ? manager.closeQuietly(client) : Effect.void,
          ),
        );

        return { client, transport, transportType };
      });

      const loggedAttempt = Effect.suspend(() => {
        attempts += 1;
        const attemptNumber = attempts;
        const attemptStartedAt = Date.now();
        return attemptConnect.pipe(
          Effect.tapError((error) =>
            manager.logger.warn("MCP connect attempt failed", {
              serverName,
              transportType: transportKind,
              attempt: attemptNumber,
              maxAttempts: CONNECT_MAX_RETRIES + 1,
              durationMs: Date.now() - attemptStartedAt,
              reason: connectFailureReason(error),
              errorName: error.name,
              willRetry: attemptNumber <= CONNECT_MAX_RETRIES && isRetryableConnectError(error),
            }),
          ),
        );
      });

      const { client, transport, transportType } = yield* retryWithBackoff(loggedAttempt, {
        maxRetries: CONNECT_MAX_RETRIES,
        initialDelayMs: 1000,
        maxDelayMs: 10_000,
        shouldRetry: isRetryableConnectError,
      }).pipe(
        Effect.tapError((error) =>
          manager.logger.error("MCP server connect failed", {
            serverName,
            transportType: transportKind,
            attempts,
            durationMs: Date.now() - connectStartedAt,
            reason: connectFailureReason(error),
          }),
        ),
        Effect.mapError((error: unknown) => {
          const errorMessage = toError(error).message;
          const suggestion =
            error instanceof InteractiveAuthRequiredError
              ? `Run: jazz mcp auth ${config.name}`
              : isStdioConfig(config)
                ? `Check that the command "${config.command}" is available and the server is configured correctly`
                : `Check that the URL "${config.url}" is accessible and the server is running`;
          return new MCPConnectionError({
            serverName: config.name,
            reason: `Failed to connect to MCP server: ${errorMessage}`,
            cause: error,
            suggestion,
          });
        }),
      );

      const rawCapabilities = client.getServerCapabilities();
      const capabilities: MCPServerCapabilities | undefined = rawCapabilities
        ? {
            ...(rawCapabilities.tools !== undefined ? { tools: rawCapabilities.tools } : {}),
            ...(rawCapabilities.prompts !== undefined ? { prompts: rawCapabilities.prompts } : {}),
            ...(rawCapabilities.resources !== undefined
              ? { resources: rawCapabilities.resources }
              : {}),
          }
        : undefined;

      const protocolEra = client.getProtocolEra();

      manager.connections.set(config.name, {
        serverName: config.name,
        client,
        transport,
        transportType,
        capabilities,
        protocolEra,
        instructions: client.getInstructions(),
      });

      yield* manager.logger.info("MCP server connected", {
        serverName,
        transportType,
        protocolEra: protocolEra ?? "unknown",
        attempts,
        durationMs: Date.now() - connectStartedAt,
        hasTools: capabilities?.tools !== undefined,
        hasPrompts: capabilities?.prompts !== undefined,
        hasResources: capabilities?.resources !== undefined,
      });
    }).pipe(
      Effect.mapError((error: unknown) => {
        if (error instanceof MCPConnectionError) {
          return error;
        }
        const errorMessage = toError(error).message;
        return new MCPConnectionError({
          serverName: config.name,
          reason: `Unexpected error during connection: ${errorMessage}`,
          cause: error,
          suggestion: `Check the MCP server configuration and logs for more details`,
        });
      }),
    );
  }

  disconnectServer(serverName: string): Effect.Effect<void, MCPDisconnectionError, LoggerService> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const connection = manager.connections.get(serverName);
      if (!connection) {
        yield* manager.logger.debug("MCP server was not connected", { serverName });
        return;
      }
      const disconnectStartedAt = Date.now();

      // Dropped from the map first: a close that hangs must not leave a dead
      // connection looking live to the next caller.
      manager.connections.delete(serverName);

      yield* Effect.tryPromise({
        try: () => connection.client.close(),
        catch: toError,
      }).pipe(
        Effect.catch(() =>
          manager.logger.warn("MCP client close failed", {
            serverName,
            errorType: "close_failed",
          }),
        ),
      );

      yield* manager.logger.info("MCP server disconnected", {
        serverName,
        transportType: connection.transportType,
        durationMs: Date.now() - disconnectStartedAt,
      });
    });
  }

  getServerTools(
    serverName: string,
  ): Effect.Effect<readonly MCPTool[], MCPToolDiscoveryError, LoggerService> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const connection = manager.connections.get(serverName);
      if (!connection) {
        return yield* Effect.fail(
          new MCPToolDiscoveryError({
            serverName,
            reason: `MCP server ${serverName} is not connected`,
            suggestion: `Call connectServer() before getting tools`,
          }),
        );
      }

      const discoveryStartedAt = Date.now();
      let discoveryAttempts = 0;
      const tools = yield* retryWithBackoff(
        Effect.tryPromise({
          try: async () => {
            discoveryAttempts += 1;
            const collected: MCPTool[] = [];
            let cursor: string | undefined;

            for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
              const result = await connection.client.listTools(
                cursor === undefined ? {} : { cursor },
              );

              for (const tool of result.tools) {
                collected.push(toMCPTool(tool));
              }

              cursor = result.nextCursor;
              if (cursor === undefined) {
                break;
              }
            }

            return collected;
          },
          catch: toError,
        }),
        { maxRetries: 2, initialDelayMs: 500, maxDelayMs: 5000 },
      ).pipe(
        Effect.tapError((error) =>
          manager.logger.error("MCP tool discovery failed", {
            serverName,
            attempts: discoveryAttempts,
            durationMs: Date.now() - discoveryStartedAt,
            errorName: error.name,
          }),
        ),
        Effect.mapError(
          (error: unknown) =>
            new MCPToolDiscoveryError({
              serverName,
              reason: `Failed to get tools from MCP server: ${toError(error).message}`,
              cause: error,
              suggestion: `Check that the MCP server is running and responding correctly`,
            }),
        ),
      );

      const discoveryMeta = {
        serverName,
        attempts: discoveryAttempts,
        durationMs: Date.now() - discoveryStartedAt,
      };
      if (tools.length === 0) {
        yield* manager.logger.warn("No MCP tools discovered", { ...discoveryMeta, toolCount: 0 });
      } else {
        yield* manager.logger.debug("MCP tools discovered", {
          ...discoveryMeta,
          toolCount: tools.length,
        });
      }

      return tools;
    });
  }

  callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    onProgress?: ProgressReporter,
  ): Effect.Effect<MCPToolResult, MCPToolExecutionError, LoggerService> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const connection = manager.connections.get(serverName);
      if (!connection) {
        return yield* Effect.fail(
          new MCPToolExecutionError({
            serverName,
            toolName,
            reason: `MCP server ${serverName} is not connected`,
            suggestion: `The connection may have dropped; retry to reconnect`,
          }),
        );
      }

      const callStartedAt = Date.now();
      const result = yield* Effect.tryPromise({
        try: () =>
          connection.client.callTool(
            { name: toolName, arguments: args },
            onProgress
              ? {
                  onprogress: (progress) => {
                    onProgress({
                      progress: progress.progress,
                      ...(progress.total !== undefined ? { total: progress.total } : {}),
                      ...(progress.message !== undefined ? { message: progress.message } : {}),
                    });
                  },
                  // A server that keeps reporting is working, not hung — let it
                  // keep going rather than timing out mid-report.
                  resetTimeoutOnProgress: true,
                  maxTotalTimeout: CALL_TIMEOUT_MS,
                }
              : undefined,
          ),
        catch: toError,
      }).pipe(
        Effect.timeoutOrElse({
          duration: `${CALL_TIMEOUT_MS} millis`,
          orElse: () => Effect.fail(new McpCallTimeoutError(CALL_TIMEOUT_MS)),
        }),
        Effect.tapError((error) =>
          manager.logger.warn("MCP tool call failed", {
            serverName,
            toolName,
            durationMs: Date.now() - callStartedAt,
            reason: error instanceof McpCallTimeoutError ? "timeout" : "call_error",
            errorName: error.name,
          }),
        ),
        Effect.mapError(
          (error: unknown) =>
            new MCPToolExecutionError({
              serverName,
              toolName,
              reason: `MCP tool execution failed: ${toError(error).message}`,
              cause: error,
              suggestion: `Check that the tool arguments are correct and the MCP server is functioning properly`,
            }),
        ),
      );

      return {
        ...(result.content !== undefined ? { content: result.content } : {}),
        ...(result.structuredContent !== undefined
          ? { structuredContent: result.structuredContent }
          : {}),
        ...(result.isError !== undefined ? { isError: result.isError === true } : {}),
      };
    });
  }

  getServerPrompts(
    serverName: string,
  ): Effect.Effect<readonly MCPPrompt[], MCPPromptError, LoggerService> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const connection = manager.connections.get(serverName);
      if (!connection) {
        return yield* Effect.fail(
          new MCPPromptError({
            serverName,
            reason: `MCP server ${serverName} is not connected`,
            suggestion: `Call connectServer() before listing prompts`,
          }),
        );
      }

      // Asking a server that never advertised prompts earns a "method not
      // found" error; absence of the capability is a normal answer, not a
      // failure.
      if (connection.capabilities?.prompts === undefined) {
        yield* manager.logger.debug("MCP server does not advertise prompts");
        return [];
      }

      return yield* Effect.tryPromise({
        try: async () => {
          const collected: MCPPrompt[] = [];
          let cursor: string | undefined;

          for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
            const result = await connection.client.listPrompts(
              cursor === undefined ? {} : { cursor },
            );

            for (const prompt of result.prompts) {
              collected.push({
                name: prompt.name,
                ...(prompt.title !== undefined ? { title: prompt.title } : {}),
                ...(prompt.description !== undefined ? { description: prompt.description } : {}),
                ...(prompt.arguments !== undefined
                  ? {
                      arguments: prompt.arguments.map((argument) => ({
                        name: argument.name,
                        ...(argument.description !== undefined
                          ? { description: argument.description }
                          : {}),
                        ...(argument.required !== undefined ? { required: argument.required } : {}),
                      })),
                    }
                  : {}),
              });
            }

            cursor = result.nextCursor;
            if (cursor === undefined) {
              break;
            }
          }

          return collected;
        },
        catch: toError,
      }).pipe(
        Effect.mapError(
          (error: unknown) =>
            new MCPPromptError({
              serverName,
              reason: `Failed to list prompts: ${toError(error).message}`,
              cause: error,
              suggestion: `Check that the MCP server is running and responding correctly`,
            }),
        ),
      );
    });
  }

  getPrompt(
    serverName: string,
    promptName: string,
    args: Record<string, string>,
  ): Effect.Effect<MCPPromptResult, MCPPromptError, LoggerService> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const connection = manager.connections.get(serverName);
      if (!connection) {
        return yield* Effect.fail(
          new MCPPromptError({
            serverName,
            reason: `MCP server ${serverName} is not connected`,
            suggestion: `Call connectServer() before resolving a prompt`,
          }),
        );
      }

      const result = yield* Effect.tryPromise({
        try: () => connection.client.getPrompt({ name: promptName, arguments: args }),
        catch: toError,
      }).pipe(
        Effect.mapError(
          (error: unknown) =>
            new MCPPromptError({
              serverName,
              reason: `Failed to resolve prompt "${promptName}": ${toError(error).message}`,
              cause: error,
              suggestion: `Check the prompt name and that all required arguments were supplied`,
            }),
        ),
      );

      return {
        ...(result.description !== undefined ? { description: result.description } : {}),
        messages: result.messages.map((message) => ({
          role: message.role,
          content: message.content,
        })),
      };
    });
  }

  /**
   * Answer a server's `elicitation/create`.
   *
   * Declines rather than blocking whenever there is nobody to ask — an
   * unattended bridge or scheduled run has no way to surface a dialog, and a
   * hung request there would stall the whole job.
   */
  private async handleElicitation(
    serverName: string,
    params: {
      mode?: string | undefined;
      message?: string | undefined;
      requestedSchema?: unknown;
    },
  ): Promise<{
    action: "accept" | "decline" | "cancel";
    content?: Record<string, string | number | boolean | string[]>;
  }> {
    const handler = this.elicitationHandler;

    if (!handler) {
      await Effect.runPromise(
        this.logger.debug("MCP elicitation declined: surface cannot prompt the user"),
      );
      return { action: "decline" };
    }

    // URL mode hands the user off to a browser page the server controls. Jazz
    // has no way to confirm what happens there, so it is declined rather than
    // silently opened.
    if (params.mode === "url") {
      await Effect.runPromise(
        this.logger.warn("MCP URL-mode elicitation declined", { errorType: "unsupported_mode" }),
      );
      return { action: "decline" };
    }

    const request: MCPElicitationRequest = {
      serverName,
      message: typeof params.message === "string" ? params.message : "",
      fields: toElicitationFields(params.requestedSchema),
    };

    try {
      const response: MCPElicitationResponse = await handler(request);
      if (response.action !== "accept") {
        return { action: response.action };
      }

      // v2 types elicitation content precisely, and a readonly array is not
      // assignable to the mutable one the wire type declares.
      const content: Record<string, string | number | boolean | string[]> = {};
      for (const [key, value] of Object.entries(response.content)) {
        // `Array.isArray` does not narrow a readonly array out of the union,
        // so the scalar cases are what get tested.
        content[key] =
          typeof value === "string" || typeof value === "number" || typeof value === "boolean"
            ? value
            : [...value];
      }
      return { action: "accept", content };
    } catch {
      await Effect.runPromise(
        this.logger.warn("MCP elicitation handler failed", { errorType: "handler_failed" }),
      );
      return { action: "cancel" };
    }
  }

  onElicitation(handler: ElicitationHandler): Effect.Effect<() => void, never> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.sync(() => {
      manager.elicitationHandler = handler;
      return () => {
        if (manager.elicitationHandler === handler) {
          manager.elicitationHandler = undefined;
        }
      };
    });
  }

  getServerResources(
    serverName: string,
  ): Effect.Effect<readonly MCPResource[], MCPResourceError, LoggerService> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const connection = manager.connections.get(serverName);
      if (!connection) {
        return yield* Effect.fail(
          new MCPResourceError({
            serverName,
            reason: `MCP server ${serverName} is not connected`,
            suggestion: `Call connectServer() before listing resources`,
          }),
        );
      }

      if (connection.capabilities?.resources === undefined) {
        return [];
      }

      return yield* Effect.tryPromise({
        try: async () => {
          const collected: MCPResource[] = [];
          let cursor: string | undefined;

          for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
            const result = await connection.client.listResources(
              cursor === undefined ? {} : { cursor },
            );

            for (const resource of result.resources) {
              collected.push({
                uri: resource.uri,
                name: resource.name,
                title: resource.title,
                description: resource.description,
                mimeType: resource.mimeType,
              });
            }

            cursor = result.nextCursor;
            if (cursor === undefined) {
              break;
            }
          }

          return collected;
        },
        catch: toError,
      }).pipe(
        Effect.mapError(
          (error: unknown) =>
            new MCPResourceError({
              serverName,
              reason: `Failed to list resources: ${toError(error).message}`,
              cause: error,
              suggestion: `Check that the MCP server is running and responding correctly`,
            }),
        ),
      );
    });
  }

  readResource(
    serverName: string,
    uri: string,
  ): Effect.Effect<readonly MCPResourceContent[], MCPResourceError, LoggerService> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const connection = manager.connections.get(serverName);
      if (!connection) {
        return yield* Effect.fail(
          new MCPResourceError({
            serverName,
            reason: `MCP server ${serverName} is not connected`,
            suggestion: `Call connectServer() before reading a resource`,
          }),
        );
      }

      const result = yield* Effect.tryPromise({
        try: () => connection.client.readResource({ uri }),
        catch: toError,
      }).pipe(
        Effect.mapError(
          (error: unknown) =>
            new MCPResourceError({
              serverName,
              reason: `Failed to read resource "${uri}": ${toError(error).message}`,
              cause: error,
              suggestion: `Check that the URI is one the server advertises`,
            }),
        ),
      );

      return result.contents.map((content) => ({
        uri: content.uri,
        mimeType: content.mimeType,
        ...("text" in content && typeof content.text === "string" ? { text: content.text } : {}),
        ...("blob" in content && typeof content.blob === "string" ? { blob: content.blob } : {}),
      }));
    });
  }

  getResourceTemplates(
    serverName: string,
  ): Effect.Effect<readonly MCPResourceTemplate[], MCPResourceError, LoggerService> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const connection = manager.connections.get(serverName);
      if (!connection || connection.capabilities?.resources === undefined) {
        return [];
      }

      return yield* Effect.tryPromise({
        try: async () => {
          const result = await connection.client.listResourceTemplates({});
          return result.resourceTemplates.map((template) => ({
            uriTemplate: template.uriTemplate,
            name: template.name,
            title: template.title,
            description: template.description,
            mimeType: template.mimeType,
          }));
        },
        catch: toError,
      }).pipe(
        // A server may advertise `resources` without implementing templates, so
        // a failure here means "none", not a broken server.
        Effect.catch((error) =>
          manager.logger
            .debug("MCP resource templates unavailable", {
              serverName,
              errorName: error.name,
            })
            .pipe(Effect.as([] as readonly MCPResourceTemplate[])),
        ),
      );
    });
  }

  completeArgument(
    serverName: string,
    reference: { readonly type: "prompt" | "resource"; readonly name: string },
    argumentName: string,
    partialValue: string,
    resolvedArguments: Record<string, string> = {},
  ): Effect.Effect<readonly string[], never, LoggerService> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const connection = manager.connections.get(serverName);
      if (!connection) {
        return [];
      }

      return yield* Effect.tryPromise({
        try: async () => {
          const result = await connection.client.complete({
            ref:
              reference.type === "prompt"
                ? { type: "ref/prompt", name: reference.name }
                : { type: "ref/resource", uri: reference.name },
            argument: { name: argumentName, value: partialValue },
            // Servers may narrow one argument by the values already chosen for
            // earlier ones; without this such an argument completes to nothing.
            ...(Object.keys(resolvedArguments).length > 0
              ? { context: { arguments: resolvedArguments } }
              : {}),
          });
          return result.completion.values;
        },
        catch: toError,
      }).pipe(
        // Completion is a convenience: a server that does not implement it
        // should cost the user a picker, not the whole prompt.
        Effect.catch((error) =>
          manager.logger
            .debug("MCP argument completion unavailable", {
              serverName,
              referenceType: reference.type,
              errorName: error.name,
            })
            .pipe(Effect.as([] as readonly string[])),
        ),
      );
    });
  }

  getProtocolEra(serverName: string): Effect.Effect<string | undefined, never> {
    return Effect.sync(() => this.connections.get(serverName)?.protocolEra);
  }

  getInstructions(serverName: string): Effect.Effect<string | undefined, never> {
    return Effect.sync(() => {
      const connection = this.connections.get(serverName);
      return connection?.client.transport === undefined ? undefined : connection.instructions;
    });
  }

  getCapabilities(serverName: string): Effect.Effect<MCPServerCapabilities | undefined, never> {
    return Effect.sync(() => this.connections.get(serverName)?.capabilities);
  }

  onToolsChanged(handler: ToolsChangedHandler): Effect.Effect<() => void, never> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.sync(() => {
      manager.toolsChangedHandlers.add(handler);
      return () => manager.toolsChangedHandlers.delete(handler);
    });
  }

  /**
   * Connect (if needed), list tools, then release only the connection this call itself
   * opened — leaving an already-connected server untouched — regardless of whether
   * listing succeeds or fails.
   */
  discoverTools(
    config: MCPServerConfig,
  ): Effect.Effect<
    readonly MCPTool[],
    MCPConnectionError | MCPToolDiscoveryError | MCPDisconnectionError,
    LoggerService
  > {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const wasConnected = manager.connections.has(config.name);

      yield* manager.connectServer(config);

      const releaseIfOpenedHere = wasConnected
        ? Effect.void
        : manager.disconnectServer(config.name).pipe(
            Effect.catch(() =>
              manager.logger.warn("MCP disconnect after discovery failed", {
                serverName: config.name,
                errorType: "disconnect_failed",
              }),
            ),
          );

      return yield* manager.getServerTools(config.name).pipe(Effect.ensuring(releaseIfOpenedHere));
    });
  }

  listServers(): Effect.Effect<readonly MCPServerConfig[], never, AgentConfigService> {
    return Effect.gen(function* () {
      const configService = yield* AgentConfigServiceTag;
      const mcpServers = yield* configService.getOrElse<Record<string, MCPServerConfig>>(
        "mcpServers",
        {},
      );
      return Object.entries(mcpServers).map(([name, config]) => ({
        ...config,
        name,
      }));
    });
  }

  isConnected(serverName: string): Effect.Effect<boolean, never> {
    return Effect.sync(() => this.connections.has(serverName));
  }

  disconnectAllServers(): Effect.Effect<void, MCPDisconnectionError, LoggerService> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const manager = this;
    return Effect.gen(function* () {
      const serverNames = Array.from(manager.connections.keys());
      yield* manager.logger.debug("Disconnecting MCP servers", { serverCount: serverNames.length });

      yield* Effect.all(
        serverNames.map((serverName) =>
          manager.disconnectServer(serverName).pipe(
            Effect.catch(() =>
              manager.logger.warn("MCP server disconnect failed", {
                serverName,
                errorType: "disconnect_failed",
              }),
            ),
          ),
        ),
        { concurrency: "unbounded" },
      );

      yield* manager.logger.debug("All MCP servers disconnected");
    });
  }
}

/**
 * Create MCP Server Manager layer
 */
export function createMCPServerManagerLayer(): Layer.Layer<MCPServerManager, never, LoggerService> {
  return Layer.effect(
    MCPServerManagerTag,
    Effect.gen(function* () {
      const logger = yield* LoggerServiceTag;
      return new MCPServerManagerImpl(logger);
    }),
  );
}
