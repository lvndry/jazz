---
description: "Connect Jazz agents to local and remote MCP servers with lazy startup, OAuth, deferred tool schemas, explicit trust, and per-agent tool selection."
---

# Connect MCP servers to Jazz

Use a Model Context Protocol (MCP) server to connect an agent to services such as notes,
issue trackers, or infrastructure APIs. Add the server, test its connection, then grant it
to the agents that need it.

Jazz connects only to MCP servers referenced by the active agent. Connections and full tool schemas are lazy, so an unavailable server does not delay unrelated agents and a large catalog does not occupy the model context before a tool is needed.

## Add a local server

For a simple executable, put the command after the server name. Jazz options such as `--env` can
follow the command:

```bash
jazz mcp add my-server /path/to/my-mcp-server \
  --env SERVICE_URL="https://your-service-url" \
  --env SERVICE_API_KEY="your-api-key" \
  --env LOG_LEVEL=info
```

If the server command has its own flags, put Jazz options before `--` and put the server command
and its arguments after it. The delimiter keeps those flags from being parsed as Jazz options:

```bash
jazz mcp add notes -- \
  npx -y @modelcontextprotocol/server-filesystem "$HOME/notes"
```

Jazz writes the definition to the standard user-level `~/.agents/mcp.json`, readable only by you
(mode 0600). `--env` values go to the OS keyring (or `$JAZZ_HOME/secrets.json` where there is no
keyring); the file keeps each variable name with an empty value, and Jazz fills it in when it starts
the server. When no keyring accepts a value, for example with `JAZZ_DISABLE_KEYRING` set, Jazz
writes it into the file instead and `jazz mcp add` says so. Other tools that read
`~/.agents/mcp.json` see the empty values.

A value you type into `~/.agents/mcp.json` yourself is used as written. To move one into the
keyring, run `jazz mcp add` for the server again.

If saving a replacement fails, Jazz attempts to restore the previous credentials and reports
any keyring refusal to restore them. Jazz refuses to overwrite an existing keyring placeholder
whose value it cannot read; unlock the keyring and retry, or remove the server before adding
fresh credentials. Removing a server deletes its credentials only after its definition has
been removed successfully.

A repository can commit its own `./.agents/mcp.json`. Its servers are added to yours, but a
project server never replaces one of yours: when both define the same name, Jazz keeps your
definition and prints a warning naming the project file. Rename one of them to use both.

Equivalent JSON:

```json
{
  "mcpServers": {
    "notes": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/notes"]
    }
  }
}
```

Jazz infers the transport from the definition: an entry with `url` is a remote (HTTP) server, and
an entry with `command` is a local (stdio) server, so `transport` can be left out. `"transport":
"sse"` is read as HTTP. An entry that sets both `url` and `command`, neither, or a `transport` that
contradicts them is skipped with a warning naming the server and its file, and `jazz mcp add`
refuses it.

Use `--env KEY=value` for values the child process needs. Treat committed project MCP definitions as executable configuration: review commands, packages, arguments, and environment access before running them.

## Add a remote server with OAuth

```bash
jazz mcp add cloudflare --transport http https://mcp.cloudflare.com/mcp
jazz mcp auth cloudflare
jazz mcp test cloudflare
```

Without static headers, Jazz performs the remote server's OAuth flow and stores the resulting tokens through its secret storage. `jazz mcp logout cloudflare` removes them.

Tokens are filed under the server's name and its URL. A definition that reuses the name with a
different URL, for example a project config pointing `linear` at another host, finds no token and
has to run its own `jazz mcp auth`. Changing a server's URL yourself means authorizing it again.

For a service credential, `--header KEY=value` adds a static HTTP header. Like `--env`, the value
goes to the keyring and the definition keeps the header name. Prefer OAuth when the server
supports it; a literal header typed into a committed `.agents/mcp.json` is plaintext and must not
be committed.

## Give the tools to an agent

```bash
jazz agent edit <agent-name>
```

Select the MCP server category in the tool picker. Jazz prefixes registered tool names with `mcp_<server>_`, preventing two servers with the same upstream tool name from colliding.

An agent connects only to servers implied by its selected MCP tools. Removing the category from that agent removes its access without disabling the server for every other agent.

## Trust controls approval, not identity

New MCP servers are untrusted. Jazz treats every tool from an untrusted server as high-risk even if the server labels it read-only. This prevents a hostile server from bypassing approval with dishonest annotations.

After reviewing who operates the server and how it describes tools, you may allow its annotations to influence risk:

```bash
jazz mcp trust notes
jazz mcp untrust notes
```

For a trusted server:

- `readOnlyHint` becomes `read-only`;
- `destructiveHint` remains `high-risk`;
- an unannotated tool becomes `low-risk`.

Trust does not auto-approve everything, grant filesystem access, or override the active run policy. It means Jazz may rely on that server's annotations when deciding which tools require approval.

Trust comes only from you. Jazz reads it from `mcpServers.<name>.trusted` in your global
`~/.jazz/config.json` (which `jazz mcp trust` writes), and applies it only to a server defined in
your own `~/.agents/mcp.json`. A `trusted` field inside any `mcp.json`, or in a project's
`./.jazz/config.json`, is ignored, the latter with a warning. A server defined by a project's
`./.agents/mcp.json` stays untrusted, and `jazz mcp trust` refuses it: review it, then add it with
`jazz mcp add` to trust your own copy. `jazz mcp list` labels project servers.

## Inspect before using

```bash
jazz mcp list
jazz mcp list --tools
jazz mcp test <server>
```

`list --tools` connects to configured servers and shows advertised tools. `test` reports one server's tools, prompts, and capabilities. Use these commands before assigning an unfamiliar server to an agent.

## Large tool catalogs

Jazz initially gives the model tool names and short summaries. The agent calls `search_tools` to retrieve relevant full schemas. This keeps integrations such as Cloudflare's API, thousands of possible endpoints, usable without putting every parameter into every prompt.

Servers can announce a changed tool list during a live process. Jazz updates the registry, adds newly advertised tools, and removes retired ones without requiring a restart.

## Resources and prompts

When a server advertises MCP resources, Jazz exposes bounded resource-list and resource-read tools for that server. Catalogs and resource bodies are capped so one server cannot flood the model context.

MCP prompts are server-provided templates, not trusted system instructions. Treat their contents and every tool result as external input.

## Server instructions

An MCP server can return an `instructions` string when it connects, usually a hint about which
tool to call first or what its tools need. Jazz adds that text to the system prompt for each
server the run is connected to, so the model reads it before its first tool call.

- The text is the server author's, so it appears in the untrusted-content envelope, attributed to
  the server by name, below a heading that says so. It is a hint about that server's tools; it
  cannot widen what the agent may do, and an untrusted server's tools stay high-risk.
- Control, zero-width and bidirectional characters are removed. Each server keeps its first 2,000
  characters and all servers together keep 6,000. A cut ends with a visible marker.
- Only servers that connected in the run contribute. A server that failed to connect, dropped, or
  sent no instructions adds nothing.
- Servers appear in name order, and the text is read from the connection, so it is the same on
  every turn of a conversation. Connecting a new server, losing one, or a server changing its
  instructions changes the prompt once; the provider's prompt cache then rebuilds from the
  changed section on the next request and is stable again afterward.

## Failure behavior

- A server that is not selected by the active agent is never connected.
- A selected server that cannot start or authenticate is reported as unavailable; the agent continues without its tools.
- OAuth required in a headless run fails with authorization guidance rather than opening an unusable browser flow.
- A tool removed by a server is unregistered from the live process.
- Invalid tool arguments are ultimately authoritative at the MCP server because JSON Schema conversion can be lossy.

Every connection step is logged with the server name, so `grep '"serverName":"github"'` (JSON
logs) or `grep 'serverName=github'` follows one server through a session:

| Log line                     | Fields                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------- |
| `MCP connect attempt failed` | `attempt`, `maxAttempts`, `durationMs`, `reason`, `willRetry`                 |
| `MCP server connect failed`  | `attempts`, `durationMs`, `reason` after the last attempt                     |
| `MCP server connected`       | `transportType`, `protocolEra`, `attempts`, `durationMs`, advertised features |
| `MCP tool list changed`      | `toolCount` after the server announced a change                               |
| `MCP tool call failed`       | `toolName`, `durationMs`, `reason` (`timeout` or `call_error`)                |
| `MCP server disconnected`    | `transportType`, `durationMs`                                                 |

`reason` is one of `auth_required`, `unauthorized`, `command_not_found`, `permission_denied`,
`connection_refused`, `connection_reset`, `network_timeout`, `handshake_timeout` or `other`. The
server's own error text is not logged.

## Configuration ownership

Full server definitions belong only in `~/.agents/mcp.json` or `./.agents/mcp.json`. Jazz configuration may override an existing server's `enabled` state from the global or project config file, and its `trusted` state from the global file only. Command, URL, arguments, headers, and environment fields placed only in `~/.jazz/config.json` do not define a server.

```bash
jazz mcp disable <server>
jazz mcp enable <server>
jazz mcp remove <server>
```

## Security checklist

- Prefer the server's OAuth flow to committed bearer headers.
- `jazz config show` redacts env and header values, including names containing dots; `jazz config show --reveal` prints them.
- Scope the upstream account and token independently of Jazz.
- Keep mutation tools unavailable to agents that only need reads.
- Leave third-party servers untrusted until their annotations and operator are acceptable.
- Treat tool results, resources, prompts, and tool-list changes as untrusted input.
- Apply network egress controls outside Jazz when a server must reach only specific hosts.

See the [Cloudflare incident-response tutorial](../guides/contain-cloudflare-attack.md) for a real remote MCP workflow, [Tools and approvals](../security/approvals.md) for gating, and [Secrets and egress](../security/secrets-and-egress.md) for the data boundary.
