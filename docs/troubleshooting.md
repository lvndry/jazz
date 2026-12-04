---
description: "Fix common Jazz problems: rejected provider keys, a local model that never answers, empty replies, missing tools, keyring errors, a stopped daemon, and where logs are."
---

# Troubleshooting

Find your symptom in this page. For configuration or startup failures, run
`jazz config validate` first. Use `jazz config show` to inspect resolved settings
and `--debug` to collect details from a failing command.

```bash
jazz config validate    # names every setting Jazz rejects, and suggests the one you meant
jazz config show        # the configuration Jazz actually resolved
jazz config resolved    # the same, with the layer that set each value and any value ignored
jazz --debug <command>  # the same command, logging at debug level
```

## Where the logs are

Everything is under `~/.jazz/logs` (or `$JAZZ_HOME/logs`, or `$JAZZ_LOG_DIR` when set).

| File                                         | Holds                                                       |
| -------------------------------------------- | ----------------------------------------------------------- |
| `jazz.log`                                   | Everything not tied to one conversation                     |
| `<agent-id>__<conversation-id>.log`          | One conversation or run: model requests, tool calls, errors |
| `<workflow>.log`, `<workflow>.error.log`     | Output of a scheduled workflow                              |
| `reminder-<id>.log`, `wake-trigger-<id>.log` | Output of a one-shot reminder or wake-up                    |

A conversation's log marks each turn with `Chat turn started` and `Chat turn finished`. A
message you sent while the agent was working shows up as `Queued input delivered into the
running turn`, with the turn it joined. A stop you asked for shows up in `jazz.log` as
`Run interrupt requested`, naming the key and the interface (fullscreen or Ink).

Set `logging.level` to `debug` in `~/.jazz/config.json` to keep debug logging on, and
`logging.format` to `json` for one object per line. `--verbose` only adds detail to
`jazz agent list`; it does not change what is logged.

### A chat bridge's own log

The Telegram, Discord, iMessage, WhatsApp and Photon bridges write one JSON object per line to
their output, which the service manager keeps (`docker compose logs`, `journalctl`,
`jazz imessage logs`). Info and debug lines go to stdout, warnings and errors to stderr. Each line
has `at`, `level`, `bridge` and `msg`, plus fields such as `runId`, `pid`, `uid`, `exitCode`,
`durationMs`, `attempt` and `errorName`. Message text, prompts, answers, names, phone numbers and
tokens are never logged.

A conversation is named by `chat`, a 12-character keyed hash of its chat id, never by the id
itself (on WhatsApp and iMessage that id is a phone number). The key is `chat-ref.key` in the
bridge's data directory, so a ref stays the same across restarts. On Telegram and Discord,
`jazz-chat <chat id>` prints the chat's ref. `runId` ties a bridge line to the conversation's
run log in `logs/runs/`, whose first line carries the same `runId`.

`JAZZ_BOT_LOG_LEVEL` sets the lowest level written: `debug`, `info` (default), `warn` or `error`.
`debug` adds a line per stream event and per stdin write.

| Message                                | Level | What it tells you                                                                                          |
| -------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------- |
| `run spawned`                          | info  | A `jazz run` started: `pid`, `uid`, `timeoutMs`, `killAfterMs`                                             |
| `run first event`                      | info  | `firstEventMs`: how long before the run said anything                                                      |
| `run first model output`               | info  | `firstOutputMs`: how long before the model answered. A large gap here is a cold model load or a full queue |
| `run waiting on person`                | info  | The run is parked on an approval, question or secret; its kill timer is paused                             |
| `mid-turn message forwarded`           | info  | A message sent during a run was written to its stdin (`messageId`, `chars`)                                |
| `mid-turn messages taken by run`       | info  | The run confirmed reading those `messageIds`                                                               |
| `run killed after timeout`             | warn  | The bridge killed a run that outlived its timeout; `events` 0 means it never produced output               |
| `run exited`                           | info  | `exitCode`, `signal`, `stoppedBy` (`timeout`, `cancel`), `durationMs`, `events`, `stdinWrites`             |
| `run produced no envelope`             | error | The run ended without an answer; `stderrTail` holds its last plain stderr lines                            |
| `turn finished`                        | info  | `ok`, `rounds`, `tools`, and how many mid-turn messages were delivered, requeued or dropped                |
| `turn waiting for a run slot`          | info  | `JAZZ_BOT_MAX_CONCURRENT_RUNS` runs were already going                                                     |
| `mid-turn message dropped, queue full` | warn  | `JAZZ_BOT_MAX_QUEUED_MESSAGES` was reached                                                                 |
| `turn refused by daily cost cap`       | warn  | `reason` is `reached` or `unpriced`                                                                        |
| `sandbox provisioned`                  | info  | A conversation's uid and home were set up; `uidAllocated` is true the first time                           |
| `chat isolation off`                   | info  | `reason` says why conversations share one uid                                                              |
| `reminder delivered`                   | info  | `reminderId`, `lateMs`; a failed one logs `reminder delivery failed, will retry`                           |
| `health turned unhealthy`              | warn  | The platform has not answered recently; `health recovered` follows when it does                            |
| `telegram rate limit, retrying`        | warn  | `attempt`, `retryAfterMs`; `discord rate limit, retrying` is the Discord one                               |
| `poll failed, backing off`             | warn  | Telegram polling failed; `attempt`, `retryInMs`                                                            |
| `gateway closed, reconnecting`         | warn  | Discord: `closeCode`, `attempt`, `retryInMs`                                                               |
| `WhatsApp disconnected, reconnecting`  | warn  | `statusCode`, `attempt`, `retryInMs`                                                                       |
| `imsg watcher exited, restarting`      | warn  | `exitCode`, `attempt`, `retryInMs`                                                                         |
| `shutdown drained`                     | info  | A stop waited for the runs it cancelled; `shutdown grace expired with turns still busy` if it gave up      |

To follow one stuck conversation: find its `chat` ref, grep for it, and read the `run spawned`,
`run first event` and `run exited` lines of its last `runId`.

## Crash reports

When a Jazz process dies of an uncaught exception or an unhandled rejection (the daemon, a chat
bot, `jazz run`, the chat), it writes a report to `logs/crashes/` before it exits with code 1:

```text
~/.jazz/logs/crashes/crash-2026-11-05T09-14-02-117Z-telegram-bot-48211.log
```

The name carries the time, the role (`daemon`, `run`, `chat`, `cli`, or a bot such as
`telegram-bot`) and the process id. The file is plain text: the role, version, platform, runtime,
uptime, the error and its stack, and the last 100 lines the process wrote to stderr. Secret values
are replaced by placeholders, but read it before you attach it to an issue. Only the 20 newest
reports are kept.

On a crash the process also stops what it was serving first: a bot stops taking messages and
cancels its running turns, the daemon releases its lock and port, and the fullscreen interface
restores the terminal. Release steps get 3 seconds in total. The same error and the report path
are printed on stderr. When a bot's per-conversation `jazz run` crashes, the bot logs the report
path server-side; the chat only sees the usual failure message.

## The provider rejects the key

The message names the provider, for example "OpenAI API key is missing or invalid".

1. Check the agent uses the provider you think it does: `jazz agent show <agent>`.
2. Save the key again without putting it in your shell history. `jazz config set openai`
   prompts for it; replace `openai` with your provider.
3. Or supply the provider's environment variable, such as `OPENAI_API_KEY`. It takes
   precedence over the saved key; update or unset a stale variable before saving a new key.
   See [Environment variables](./configure/environment-variables.md#model-provider-keys-and-servers).
4. Jazz trims surrounding whitespace when saving a key. If it is still rejected, check
   that you copied the complete key for the correct provider.

## A local model never answers

The run waits, then fails with "Provider stream produced no first part for 120s and was
abandoned".

- **Check the server from the machine Jazz runs on**, not from your laptop when Jazz runs
  elsewhere: `curl http://127.0.0.1:11434/api/tags` for Ollama,
  `curl http://127.0.0.1:8080/v1/models` for llama.cpp.
- **Check the address Jazz uses.** A saved `llm.ollama.base_url` (or `llamacpp`, `vllm`,
  `sglang`) wins over `OLLAMA_BASE_URL` and the other variables. Change it under
  **Settings** → **LLM Providers** in the `jazz` home menu. Connection failures name
  the resolved server address used by the request, including in retry notices.
- **A large model loading from disk** can take longer than two minutes before its first
  word. Raise `llm.streamIdleTimeoutMs` (or `JAZZ_STREAM_IDLE_TIMEOUT_MS`), and set
  `llm.ollama.keep_alive` to `30m` or `-1` so Ollama keeps the model loaded between runs.
- **Read the conversation log.** `LLM stream started` names the provider, model and server
  address the request went to. `LLM HTTP error status` lines (one per retry) carry the HTTP
  status, such as a 502 from a proxy in front of vLLM. `LLM stream failed` says which wait ran
  out (`timer: first_content` before the first word, `between_parts` after) and how far the
  answer got: `partsReceived: 0` means the server never sent a byte.
- **"No models found"** means Ollama has nothing pulled: run `ollama pull <model>`.
- **"The server … rejected the request (401)"** means the server was started with an API key:
  set `llm.<provider>.api_key`, or run `jazz agent create` again, which asks for it.

[Local and air-gapped models](./getting-started/local-models.md) covers setup, and
[Diagnose provider failures](./configure/providers.md#diagnose-provider-failures) covers
tool-call problems on llama.cpp, vLLM and SGLang.

## The answer is empty

Jazz warns "model returned an empty response" when the model sent no text, no reasoning and
no tool call.

- A local model with too small a context window often stops answering once the conversation
  grows. Set `llm.numCtx` on the agent to a value the server can hold, or start a new
  conversation.
- A provider's safety filter can end an answer with nothing in it. The conversation log
  records how the request finished.
- Try the same prompt with another model to tell a model problem from a Jazz one.

## A conversation was not saved or split in two

Every save writes one line to the conversation log. Search it for `Conversation save`:

- `Conversation saved` means the save landed.
- `Conversation save rejected: invalid UI entry` names the entry kind and the schema field that
  failed. Nothing was written; please open an issue with the line.
- `Conversation save conflict: log changed since read` means another session, run or process
  saved the same conversation first. `Conversation saved as a fork after a conflict` follows,
  with the id of the new conversation that holds your turn.
- `Conversation turn waiting: held by another turn` means a second turn waited for the first to
  finish. `Conversation turn lease wait gave up` means it stopped waiting.
- `Conversation log unreadable; treating it as empty` names the file system error. Fix the
  file's permissions before the next turn, or that turn's save forks.

## The agent has no tools

Jazz sends tools only to models it knows can call them. A model the catalog does not list,
such as one released this week, gets none, and the log says
"Tools skipped because model does not support tools".

- If the model does call tools, declare it:
  `jazz config set 'llm.capabilityOverrides.<provider>."<model-id>".supportsTools' true`.
  See [Model capability overrides](./configure/providers.md#model-capability-overrides).
- With `JAZZ_OFFLINE` set and no cached catalog, no cloud model is known. Run Jazz once online,
  or see [Model catalog options](./getting-started/local-models.md#model-catalog-options).
- A persona or `deniedTools` may leave a tool out on purpose. `/tools` in a chat lists what
  the agent actually has.

## Secrets will not save

Jazz stores secrets in macOS Keychain or, on Linux, the Secret Service (`secret-tool`). A
Linux machine without a desktop session usually has no Secret Service; Jazz then uses
`~/.jazz/secrets.json`, readable only by you.

- If `$JAZZ_DISABLE_KEYRING` prevents storage, unset it or supply the secret as an
  environment variable.

## The daemon is not running

Goals, loops and in-process schedules need `jazz daemon`. Check that it answers:

```bash
curl http://127.0.0.1:4747/health    # {"ok":true,...} when it is up
```

- Started by hand, it runs in the background and prints nothing. Run
  `jazz daemon --foreground` to watch it, and `jazz daemon stop` to stop it.
- Installed as a service with `jazz daemon install`, it logs to the system:
  `journalctl -u jazz-daemon -n 50 --no-pager` on Linux,
  `log show --predicate 'process == "jazz"' --last 5m` on macOS.
- A different port needs `--port` on every command that talks to it.

See [Daemon](./concepts/daemon.md).

## A scheduled workflow did not run

```bash
jazz workflow scheduled          # is it scheduled at all?
jazz workflow history <name>     # did it start?
```

Then read `~/.jazz/logs/<workflow>.log` and `<workflow>.error.log`. A workflow scheduled
with launchd runs missed sleep slots once on wake; cron skips them. The next interactive
`jazz` offers to catch up on missed runs. With `scheduler.mode` set to `in-process`, nothing runs unless
the daemon is up. See [Scheduled runs](./surfaces/scheduled.md).

`jazz.log` records what the scheduler decided. With `logging.level: debug`, every schedule's
decision is logged too.

| Log line                                     | Means                                                                    |
| -------------------------------------------- | ------------------------------------------------------------------------ |
| `Workflow schedule installed`                | The schedule was written, with the scheduler that runs it                |
| `Schedule metadata skipped`                  | A file under `~/.jazz/schedules/` could not be read, so it is not listed |
| `Catch-up candidates found`                  | How many scheduled workflows missed a run and are offered for catch-up   |
| `Scheduled workflow slots claimed`           | Which runs this process started, by run id                               |
| `Scheduled workflow slot skipped`            | A slot missed by more than its catch-up window was recorded as skipped   |
| `Abandoned workflow runs marked interrupted` | A run's process exited before it finished                                |
| `Catch-up run failed`                        | The run started and failed; the error kind is logged                     |
| `Markdown definition skipped`                | A `WORKFLOW.md` or `SKILL.md` is unreadable or missing `name`            |
| `Spend cap blocked unattended run`           | A spend cap refused the run, naming the cap's scope and period           |
| `Stale file lock reclaimed`                  | A lock left by a process that died was taken over                        |
| `Corrupt state file quarantined`             | An unreadable state file was moved aside to `<file>.corrupt-<time>`      |

## Reporting a bug

Open an [issue](https://github.com/lvndry/jazz/issues) with `jazz --version`, your operating
system, the output of `jazz config validate`, and the relevant lines from the conversation's
log. Remove keys and personal content first: logs can contain both.
