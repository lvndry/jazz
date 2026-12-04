# Photon bridge (`jazz imessage`)

Chat with a [Jazz](../../README.md) agent on an iMessage line **of its own**,
rather than on your Apple account.

```text
iMessage  ◀──(Photon hosted line)──▶  spectrum-ts  ──▶  bridge  ──jazz run --json──▶  OpenAI / Ollama / …
```

## How this one is different

Every other bridge borrows an account you already own. `jazz imessage` answers
as _you_, which is why it needs a trigger word: iMessage marks everything you
send as yours, including the bridge's own replies, so a chat with yourself has
to be told which lines are questions.

Photon assigns the agent its own line. You text it like a person - a real
thread, no trigger word, no messaging yourself. It also runs anywhere: the Apple
side is Photon's problem, so this needs no Mac, no Full Disk Access and no
LaunchAgent.

The trade is that it is a hosted third party. Your messages pass through
Photon's infrastructure, which `jazz imessage --local` avoids for message transport.

## Requirements

- A Photon project: sign up at [app.photon.codes](https://app.photon.codes) and
  copy the project id and secret from its Settings page.
- A model backend: an API key for a cloud provider, or a local
  [Ollama](https://ollama.com) with a tool-capable model pulled.

On Photon's free shared-line pool the agent **cannot open a conversation** -
the other person has to text it first - and different recipients may see
different sending numbers. A dedicated number is a paid tier.

## Quick start

```bash
jazz imessage
```

The first run asks for the project id and secret and saves them to
`photon-credentials.json` (mode 0600) under its home, so it only asks once.
`PHOTON_PROJECT_ID` and `PHOTON_PROJECT_SECRET` skip the question, which is what
you want on a server, where the bridge refuses to start rather than ask a
terminal that is not there.

It then asks whose messages the agent should answer and remembers
the answer in `photon-allowed.json` under its home. To answer as an agent you
already have rather than a fresh assistant:

```bash
jazz imessage --agent nostra
```

From a checkout without an installed binary, `bun packages/photon-bot/src/main.ts`
is the same thing.

## Configuration

| Variable                       | Default                | What it does                                                                                                                                                         |
| ------------------------------ | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PHOTON_PROJECT_ID`            | _(asked on first run)_ | Project id from app.photon.codes.                                                                                                                                    |
| `PHOTON_PROJECT_SECRET`        | _(asked on first run)_ | Project secret. Anything holding it can send as your line; saved 0600.                                                                                               |
| `PHOTON_ALLOWED_HANDLES`       | _(asked on first run)_ | Comma-separated handles allowed to write to the agent. Punctuation and case are normalised.                                                                          |
| `PHOTON_OPERATOR_HANDLES`      | _(none)_               | Handles allowed to turn approvals off (`/mode yolo`). Unset: nobody can, from chat.                                                                                  |
| `JAZZ_HOME`                    | `~/.jazz-photon`       | Data directory: agents, conversations, reminders, usage.                                                                                                             |
| `JAZZ_PHOTON_AGENT`            | `photon`               | Seed agent every per-chat agent is cloned from. `--agent` sets this and copies the agent in.                                                                         |
| `JAZZ_APPROVAL_POLICY`         | `low-risk`             | Tier above which tools stop and ask.                                                                                                                                 |
| `JAZZ_AUTO_APPROVE_TOOLS`      | _(none)_               | Tool names that never prompt, whatever the policy.                                                                                                                   |
| `JAZZ_RUN_TIMEOUT_MS`          | `300000`               | Per-turn timeout.                                                                                                                                                    |
| `JAZZ_DAILY_COST_CAP_USD`      | `0` (off)              | Spend cap across all chats per day.                                                                                                                                  |
| `JAZZ_BOT_MAX_CONCURRENT_RUNS` | `4`                    | Agent runs in flight at once across every chat; the rest wait for a slot and are told so.                                                                            |
| `JAZZ_BOT_MAX_QUEUED_MESSAGES` | `5`                    | Messages that may wait behind a chat's current run (commands, other people's messages); more are dropped with a reply. The requester's own messages go into the run. |
| `JAZZ_BRIDGE_HEALTH_PORT`      | _(none)_               | Serve `GET /health` on `127.0.0.1:<port>`: `200` while the connection works, `503` once it has been down for 90 s.                                                   |
| `JAZZ_PHOTON_SHOW_REASONING`   | off                    | Send the run's reasoning under the answer. Off by default: each part is another notification.                                                                        |

## Attachments

Photos, PDFs and voice notes work in both directions. Inbound media arrives as
metadata plus a reader rather than as a file - unlike the local bridge, where an
iMessage attachment is already on disk - so the bytes are fetched and written
under `ph-media/` in the bridge's home, and the agent is handed the path. What it
can _read_ depends on the model: images and PDFs almost anywhere, audio and video
only where the model accepts them.

## Security

The allow-list is the whole security model, and it is deny-by-default: a message
from an unlisted handle is logged, as a hash rather than the handle, and never
answered, because replying would confirm to a stranger that something automated
reads this line. The bridge's log lines are listed in
[Troubleshooting](../../docs/troubleshooting.md#a-chat-bridges-own-log).

Unlike the containerised bridges there is no per-conversation uid sandboxing -
every chat shares one `JAZZ_HOME` and runs as your user.

**Groups are not yet distinguished from direct messages.** Every other bridge
refuses to speak in a group just because one member is allowed; that rule needs
the space's `dm`/`group` flag, which `spectrum-ts@12.8.0` exposes only behind an
index signature typed for actions. Until that is confirmed against a live line,
treat an allow-listed handle as able to reach the agent from a group too.
