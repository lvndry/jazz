# Telegram bridge

Chat with a [Jazz](../../README.md) agent from Telegram. A small Bun service
bridges Telegram to the `jazz` CLI: every message runs the agent once and replies
with the answer: with per-person model/persona switching, per-chat memory, and
Markdown rendering.

Works with any Jazz provider. **Defaults to OpenAI `gpt-5.4`**; point it at a
local [Ollama](https://ollama.com) instead for fully self-hosted, no-cloud use.

```text
Telegram  ◀──(getUpdates long-poll)──▶  bridge  ──jazz run --json──▶  OpenAI / Ollama / …
```

## Features

- 🤖 **Any Jazz agent over Telegram**: a full tool-using agent, not an echo bot.
- 🔌 **Bring your own model**: OpenAI `gpt-5.4` out of the box, or any provider Jazz supports (including local Ollama, no keys/cost).
- 🎛️ **Per-person `/model` and `/persona`**: `/model` picks from an inline keyboard of the current provider's models, or `/model openai/gpt-5.2` switches to any other provider Jazz supports outright; each user keeps their own choice.
- ♻️ **Auto reasoning**: switching model reads its advertised capabilities and enables/disables thinking so non-thinking models don't error.
- 🛡️ **Approvals you can get through fast**: a tool needing a human sends its own accept/reject message, with Approve in green and Reject in red; once answered, the option picked stays on the message, greyed out, as the record of the decision; when a model fires several tool calls at once, every outstanding prompt grows **⚡ Approve all N** / **🚫 Reject all N** so one tap clears the batch. An operator's `/mode yolo` turns approvals off for that chat entirely; `/mode safe` puts them back. In a group, only the person who asked answers their own approvals.
- 📡 **Live progress**: in your DM, the run shows as a native draft: Telegram's "Thinking…" placeholder, then the tools it calls, then the answer streaming in as it is written. Telegram's own stop button on the draft ends the run and keeps what was already written. In a group, a status bubble updates in real time with the agent's thinking, tool calls, sub-agents (🤖), and tools awaiting approval (⛔) instead, so one person's answer doesn't stream to everyone. Either way the answer lands as a new message (so it notifies) with a `✅ Done · tools · tokens · $cost` summary. A self-hosted Bot API server without drafts gets the bubble in DMs too.
- ⏰ **Reminders**: `/remind 30m …` or plain language ("remind me in 2 hours …"), scheduled by the agent itself via a native tool, resolved in your own timezone (`/tz`, or auto-set from a shared location) and delivered even across restarts.
- 📍 **Location aware**: share a pin to get oriented, find nearby places, and set your timezone automatically.
- 📊 **Compositions**: the agent can compose a polished visualization, form, or small interactive tool via `create_composition` and deliver it as either a chat image (no tap) or a tappable Telegram Web App button.
- 🎙️ **Send voice notes, photos, video and files**: a voice message or round video message is listened to and acted on; a photo, sticker, GIF, video or PDF is read. Needs a model with that input modality (Gemini for audio and video, most models for images), and the bot says so plainly when the current model can't.
- 🗂️ **One conversation per topic**: in a forum supergroup, or in your DM once **Threaded Mode** is on for the bot in @BotFather (Bot Settings; once per bot, no restart needed), each topic has its own history, its own `/new` and its own run queue, so "trip planning" and "taxes" run side by side. A topic opened without a name gets one, best-effort, from the first text or caption you send in it: a rename Telegram refuses is tried again with your next message, and a bridge restart in between leaves Telegram's placeholder. Your timezone, approval mode, model and persona apply across all of a chat's topics. Topics also share the chat's files and memory, so two topics changing the same file at the same moment can overwrite each other's edits. Reminders belong to the chat, not the topic: one set in a topic arrives in the chat's main thread.
- ✍️ **Answers as rich messages**: tables, headings, task lists, footnotes and formulas render natively, in the draft as it streams and in the answer. A price like `$5` stays a price instead of opening a formula. An answer Telegram won't take as a rich message, or one over 30,000 characters, goes out as ordinary formatted messages, then as plain text if even that is refused.
- 💬 **Per-chat memory**, 🔒 **allowlist-gated**, 🐳 **one-command Docker deploy**.

## Requirements

- Docker + Docker Compose.
- A Telegram bot token from [@BotFather](https://t.me/BotFather).
- A model backend. **either** an API key for a cloud provider (OpenAI by default)
  **or** a local [Ollama](https://ollama.com) with a tool-capable model pulled.
- Outbound HTTPS to `api.telegram.org`.
- For voice notes and video: a model that accepts audio or video input. In practice
  that means the Gemini family. Anthropic has no audio models and OpenAI has one.
  Images and PDFs work on almost anything, local Ollama vision models included. The image installs `ffmpeg` so Jazz can measure
  how long a clip is and budget context for it accurately.

## Quick start

**1. Create a bot.** Message [@BotFather](https://t.me/BotFather), `/newbot`, pick a
name and a username ending in `bot`, copy the token. Get your numeric chat id from
[@userinfobot](https://t.me/userinfobot).

**2. Configure.** From this directory (`packages/telegram-bot/src/` in the Jazz repo):

```sh
cp .env.example .env
```

Set at least `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_CHAT_IDS`, and your model
backend: by default `OPENAI_API_KEY` (uses `gpt-5.4`). To go local instead, set
`JAZZ_TELEGRAM_PROVIDER=ollama` + `JAZZ_TELEGRAM_MODEL=<pulled model>`.

**3. Run.** The image builds Jazz from the repo source, so the compose build
context is the repo root (already wired):

```sh
docker compose up -d --build
docker compose logs -f          # expect "msg":"polling Telegram for updates"
```

Message your bot: it shows a "typing…" indicator, then the agent's reply.

## Commands

| Command                 | What it does                                                                                                                                                                                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| _(any message)_         | Answered by your agent                                                                                                                                                                                                                                    |
| `/model`                | Inline keyboard of the current provider's models; `/model provider/model` (e.g. `anthropic/claude-sonnet-5`) switches you to a different provider outright                                                                                                |
| `/persona`              | Inline keyboard of available personas                                                                                                                                                                                                                     |
| `/mode [safe\|yolo]`    | Show or set this chat's approval mode. **Safe** (default) keeps `JAZZ_APPROVAL_POLICY`, so risky tools stop and ask. **Yolo** runs every tool without asking, and only `TELEGRAM_OPERATOR_IDS` may turn it on. Sticky per chat: `/new` does not reset it. |
| `/new` (`/reset`)       | Start a fresh conversation: clears earlier context; keeps your model/persona. In a topic, only that topic's conversation starts over                                                                                                                      |
| `/remind <when> <text>` | Schedule a reminder DM. `<when>` = `30m`, `1h30m`, `90s`, `2d`, `18:00`, `tomorrow 09:00`, `tue 20:00`, or `2026-08-25 20:00`. Routed through a normal agent turn, which calls the `add_reminder` tool.                                                   |
| _(natural language)_    | Just say it: "remind me to call the dentist in 2 hours". The agent calls `add_reminder` itself; it understands the same `<when>` formats as `/remind` (durations, clock times, `tomorrow HH:MM`, weekdays, absolute dates).                               |
| `/reminders`            | List your pending reminders (in your timezone); tap one to cancel                                                                                                                                                                                         |
| `/tz [zone]`            | Show or set your timezone (pick from buttons, or a city or country, e.g. `/tz Paris`) so reminder times are local                                                                                                                                         |
| `/incognito`            | Keep this conversation in memory only (nothing saved to history or memory) until `/new` or `/incognito` again                                                                                                                                             |
| `/status`               | Current model, your timezone, approval mode, today's runs/tokens/cost, daily cap, uptime                                                                                                                                                                  |
| `/help`                 | Usage                                                                                                                                                                                                                                                     |

A message you send while an answer is being written gets a 👀 reaction once it is
taken into the answer in progress or queued right behind it. When the queue is
already full, the message is dropped with a warning instead, and gets no reaction.

While a message is processing, the draft's stop button (in a DM) or the progress
bubble's **⏹ Cancel** button (in a group) kills the run; `/stop` works in both. Each answer gets **contextual follow-up buttons**: a quick
second generation proposes next steps specific to the exchange (e.g. after "where's
the nearest pharmacy" → "🧭 Directions", "🕒 Opening hours", "🔍 Go deeper"); tapping
one sends it as your next message. Answers appear instantly with static
`🔍 Go deeper` / `✂️ Shorter` buttons that upgrade to the contextual set a beat
later; set `JAZZ_TELEGRAM_DYNAMIC_CTA=0` to keep only the static ones.
The 💭 line on the progress bubble is only the tail of the model's current
thought, and that bubble is replaced when the answer lands, so the full
reasoning follows the answer as collapsed **Reasoning** quotes you tap to
expand. Very long runs are split across a few quotes, and the last one says
how much was left out; set `JAZZ_TELEGRAM_SHOW_REASONING=0` to drop them.
Set `JAZZ_DAILY_COST_CAP_USD` to cap known spend per local day, from the spend ledger in the bridge's `JAZZ_HOME` (0 = no cap).
If a completed run has no pricing metadata, its exact cost cannot be capped;
the bot records it as unpriced and pauses later requests until the next local day.

**Location.** Share a location (📎 → Location) and the bot reverse-geocodes it
(OpenStreetMap Nominatim) and hands the agent the coordinates + address, so you
can ask "where am I", "nearest pharmacy", or "directions to …". It also sets your
timezone from the coordinates (offline, via `tz-lookup`) so reminders land at the
right local time. The coordinates are stored in the conversation history
(plaintext) and sent to the geocoder: set `NOMINATIM_BASE_URL=""` to disable
reverse-geocoding (coords still passed to the agent), or point it at a self-hosted
Nominatim.

**Timezone.** Reminder times are resolved per chat: an explicit `/tz` choice, a
zone auto-detected from a shared location, then `JAZZ_BOT_DEFAULT_TIMEZONE` if the
operator set one (in that order). The server's own zone is never used. A chat with
none has no zone: the agent asks for it before scheduling a clock time and offers
`/tz` to remember the answer; a zone named in a message applies to that request.
Each `jazz run` is invoked with `--timezone <zone>`, so `18:00` means 6pm where the
sender is, across DST. Each chat's zone is stored in `tg-tz.json`.

Reminders are stored per Telegram chat's agent, one JSON file per agent under
`reminders/` in that chat's Jazz home (`reminders/tg_<chat_id>.json`), written by
the `add_reminder`/`cancel_reminder` tools rather than the bridge itself. A sweep
delivers due reminders every 20s, so they survive restarts (one due while the
bridge was down fires on next start, marked `(delayed)`). Relative durations
(`30m`, `2h`) are timezone-independent.

Each Telegram user gets an independent agent (`tg_<chat_id>.json`, cloned from the
`telegram` template on first contact), so `/model` and `/persona` change only _your_
experience. `JAZZ_TELEGRAM_PROVIDER` / `JAZZ_TELEGRAM_MODEL` / `JAZZ_REASONING` set
the defaults new chats start from. Bare `/model` lists whatever your current
provider offers. To let people switch to a **different** provider ,
`/model anthropic/claude-sonnet-5`, for example: set that provider's API key
as an env var on the bot (see `.env.example` for the full list, e.g.
`ANTHROPIC_API_KEY`) and restart the container; `JAZZ_TELEGRAM_PROVIDER`/`MODEL`
don't need to change, since they only set what a brand-new chat starts on.

**Mail & calendar.** The image ships [Himalaya](https://github.com/pimalaya/himalaya)
(email), [khal](https://github.com/pimutils/khal) + [vdirsyncer](https://github.com/pimutils/vdirsyncer)
(calendar, non-Google), and [gcalcli](https://github.com/insanum/gcalcli) (calendar,
Google): the CLIs the `email`/`calendar` skills already know how to drive via
`execute_command` (see [Email & Calendar](../../docs/configure/email-calendar.md)
and the calendar skill's [gcalcli (Google)](../../skills/calendar/SKILL.md#gcalcli-google)
section). None of them are allowlisted: like every other shell command, each call is
`high-risk` and shows up in Telegram as an Accept/Reject prompt before it runs.

Their config/data/keyring/password-store live under `/data` (the same volume
Jazz already persists) via `XDG_CONFIG_HOME`/`XDG_DATA_HOME`, so setup survives
restarts and rebuilds. **Account credentials still have to go in yourself** ,
these tools' setup wizards need a real terminal and neither the bot nor the
skills will accept a password typed into Telegram chat. None of this is
trivial, especially Google Calendar: follow it closely.

A mail account belongs to one person, so set it up **inside that person's chat
sandbox** rather than as root. `jazz-chat` opens a shell as the chat's own
user, with `HOME`, the GPG keyring and the `pass` store already pointed at its
home (see [Per-chat isolation](#per-chat-isolation)):

```sh
docker compose exec jazz-telegram jazz-chat <chat_id>
```

_Email (any provider, via Himalaya):_

```sh
himalaya   # interactive account wizard. IMAP/SMTP, or a Gmail app password
```

For Gmail specifically, generate an [app password](https://myaccount.google.com/apppasswords)
first (needs 2-Step Verification on). **Repeat this step for every account**:
running bare `himalaya` again (with a config already present) offers to add
another named account rather than reconfiguring the existing one; target a
specific one afterward with `himalaya --account account-a ...` /
`himalaya --account account-b ...`.

_Calendar, non-Google (iCloud, Nextcloud, Fastmail, any real CalDAV server), via khal/vdirsyncer:_

```sh
gpg --full-generate-key   # one-time only, for `pass`: khal/vdirsyncer store
                          # CalDAV passwords via pass, not plaintext config
pass init <your-gpg-id>   # also one-time; one key covers every account below
```

The rest is per account: namespace the `pass` entry and give each account
its own `vdirsyncer` pair/storage block (see the calendar skill's advanced
CalDAV setup) so a second account doesn't overwrite the first's credentials
or sync target:

```sh
pass insert <provider>/account-a/app-password
pass insert <provider>/account-b/app-password
vdirsyncer discover && vdirsyncer sync   # syncs every configured pair/account at once
khal configure                           # or hand-write ~/.config/khal/config, one calendar block per account
```

_Calendar, Google, via gcalcli:_ **do not use khal/vdirsyncer for Google Calendar
, it doesn't work.** Google's CalDAV endpoint rejects the standard discovery
handshake khal/vdirsyncer need (confirmed: `403 Given URL is not a homeset URL`,
even with a valid OAuth token), on top of no longer accepting app-password auth
at all. gcalcli talks to the real Calendar REST API instead.

Step 1 below is one-time, shared by every Google account. **Steps 2-4 are
per-account**: the full walkthrough here authorizes two accounts,
`account-a` and `account-b`, side by side so it's obvious how to add a
third or fourth: pick a new account name/email and a new
`$XDG_DATA_HOME` directory, then redo steps 2-4 unchanged otherwise.

1. [Google Cloud Console](https://console.cloud.google.com) → new/existing
   project → enable **Google Calendar API** → **OAuth consent screen**
   (External, add every Gmail address that will use this as a test user) →
   **Credentials → Create Credentials → OAuth client ID**, type **Desktop app**.
   This gives one `client_id`/`client_secret` shared across every account below.
2. Authorize with an isolated data directory per account: gcalcli's cache
   path is keyed off `$XDG_DATA_HOME`, not `--config-folder`, so skipping
   this means the second account's login silently overwrites the first's:

   ```sh
   XDG_DATA_HOME=/data/xdg-data/gcalcli-account-a gcalcli --client-id "$CLIENT_ID" --client-secret "$CLIENT_SECRET" init
   XDG_DATA_HOME=/data/xdg-data/gcalcli-account-b gcalcli --client-id "$CLIENT_ID" --client-secret "$CLIENT_SECRET" init
   ```

   Run these one at a time, completing steps 3-4 for `account-a` before
   starting `account-b`: don't kick off both `init`s together.

3. **If `init` hangs after you click Allow in the browser, this is a known
   issue, not a misconfiguration**: its local callback server can grab the
   wrong one of two connections a browser opens and block forever. Kill it and
   recover manually instead of retrying: build the authorization URL yourself
   for the account you're currently on
   (`https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=CLIENT_ID&redirect_uri=http://localhost:8080&scope=https://www.googleapis.com/auth/calendar&access_type=offline&prompt=select_account%20consent&login_hint=ACCOUNT_EMAIL`
   : the `redirect_uri` never needs to actually respond, and `login_hint` must
   be that specific account's address), click Allow, copy the failed
   `http://localhost:8080/?...&code=...` URL from the address bar, then
   exchange the code directly:

   ```sh
   curl -s -X POST https://oauth2.googleapis.com/token \
     -d "code=$CODE" -d "client_id=$CLIENT_ID" -d "client_secret=$CLIENT_SECRET" \
     -d "redirect_uri=http://localhost:8080" -d "grant_type=authorization_code"
   ```

   and write the JSON response into **that account's**
   `$XDG_DATA_HOME/gcalcli/oauth` (e.g. `.../gcalcli-account-a/gcalcli/oauth`)
   with keys `access_token`, `client_id`, `client_secret`, `refresh_token`,
   `token_uri` (`https://oauth2.googleapis.com/token`), `scopes` (a list) ,
   gcalcli accepts this legacy JSON shape and converts it to its normal cache
   on next use.

   **`prompt=select_account consent` and a per-account `login_hint` are not
   optional once a second account is involved.** Omit them and Google
   silently reuses whichever account is already logged into the browser, so
   `account-b`'s token ends up authenticating as `account-a`. This happened
   during initial setup and was only caught by checking step 4 below.

4. Verify **before moving on to the next account**:

   ```sh
   XDG_DATA_HOME=/data/xdg-data/gcalcli-account-a gcalcli list
   XDG_DATA_HOME=/data/xdg-data/gcalcli-account-b gcalcli list
   ```

   Each must show that account's own calendars. If two accounts show the
   same calendars, redo the one that's wrong with the `login_hint`/`prompt`
   params from step 3.

Full walkthrough, including the connection-race recovery in more detail, is in the calendar skill.

## Configuration

| Variable                       | Default                                 | Purpose                                                                                                                                                                                                                                                                 |
| ------------------------------ | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TELEGRAM_BOT_TOKEN`           | none                                    | **Required.** Bot token from @BotFather.                                                                                                                                                                                                                                |
| `TELEGRAM_ALLOWED_CHAT_IDS`    | none                                    | **Required.** Comma-separated chat ids allowed to use the bot.                                                                                                                                                                                                          |
| `TELEGRAM_OPERATOR_IDS`        | none                                    | Comma-separated Telegram user ids allowed to turn approvals off (`/mode yolo`) and use "Always allow". Unset: nobody can, from chat.                                                                                                                                    |
| `TELEGRAM_API_BASE_URL`        | `https://api.telegram.org`              | Bot API origin. Set it to a [self-hosted Bot API server](https://github.com/tdlib/telegram-bot-api), or to a local stand-in for testing.                                                                                                                                |
| `JAZZ_BOT_MAX_CONCURRENT_RUNS` | `4`                                     | Agent runs in flight at once across every chat; the rest wait for a slot and are told so.                                                                                                                                                                               |
| `JAZZ_BOT_MAX_QUEUED_MESSAGES` | `5`                                     | Messages that may wait behind a chat's current run (commands, other people's messages); more are dropped with a reply. The requester's own messages go into the run.                                                                                                    |
| `JAZZ_TELEGRAM_PROVIDER`       | `openai`                                | LLM provider: `openai`, `openrouter`, `anthropic`, `groq`, `mistral`, `deepseek`, `xai`, `ollama`, …                                                                                                                                                                    |
| `JAZZ_TELEGRAM_MODEL`          | `gpt-5.4`                               | Default model id for the provider.                                                                                                                                                                                                                                      |
| `OPENAI_API_KEY` (+ others)    | none                                    | API key for the default provider. Set any other provider's key too (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, …, see `.env.example` for the full list) to let `/model` switch to it. Not needed for unprotected local `ollama`/`llamacpp`/`vllm`/`sglang` servers.     |
| `BRAVE_API_KEY`                | none                                    | If set, `web_search` uses Brave (configured as the provider in `config.json`).                                                                                                                                                                                          |
| `JAZZ_OLLAMA_KEEP_ALIVE`       | none                                    | How long a local Ollama keeps the model loaded (`keep_alive`): `-1` pins it indefinitely, or a duration like `30m`. Unset uses Ollama's 5-minute default, so the first message after a quiet spell pays a full cold model load with no progress shown while it happens. |
| `JAZZ_REASONING`               | `medium`                                | `disable`\|`low`\|`medium`\|`high`.                                                                                                                                                                                                                                     |
| `OLLAMA_BASE_URL`              | `http://host.docker.internal:11434/api` | Ollama endpoint, used whenever a conversation's provider is `ollama` (default or via `/model`).                                                                                                                                                                         |
| `JAZZ_APPROVAL_POLICY`         | `low-risk`                              | Auto-approve tools up to: `read-only`\|`low-risk`\|`high-risk`. This is what "safe" means for the deployment; a chat on `/mode yolo` runs at `high-risk` instead.                                                                                                       |
| `JAZZ_AUTO_APPROVE_TOOLS`      | none                                    | Comma-separated tool names to auto-approve regardless of policy (e.g. `execute_command`): narrower than raising the whole tier. Tools needing approval that aren't in this list are sent to the chat as an accept/reject prompt instead of being declined.              |
| `JAZZ_RUN_TIMEOUT_MS`          | `300000`                                | Per-message agent timeout.                                                                                                                                                                                                                                              |
| `TELEGRAM_MODE`                | `polling`                               | `polling` or `webhook`.                                                                                                                                                                                                                                                 |
| `PORT`                         | `8080`                                  | In-container health-check port.                                                                                                                                                                                                                                         |
| `TELEGRAM_WEBAPP_BASE_URL`     | webhook URL's origin, else unset        | Public HTTPS origin used to serve `create_composition`'s interactive pages as Telegram Web App buttons. Unset disables interactive mode (the static/image mode always works).                                                                                           |
| `PUPPETEER_EXECUTABLE_PATH`    | `/usr/bin/chromium`                     | Browser used to screenshot `create_composition`'s static mode. The image installs Chromium and points here; Jazz ships no bundled browser. Interactive mode needs no browser.                                                                                           |

> **Model ↔ reasoning:** reasoning-capable models (`gpt-5.4`, qwen3, …) work with
> `medium`/`high`; models without it (mistral-small, gemma, …) error unless
> reasoning is `disable`. `/model` sets this automatically, from whichever
> source knows that model's capabilities: a local Ollama's own reporting, the
> models.dev catalog, or the provider's own model-listing endpoint.

## How it works

For each allowed message the bridge runs:

```sh
jazz run --no-tui --json --agent tg_<chat_id> --conversation <chat_id> "<text>"
```

`--conversation` gives per-chat memory; the per-chat agent file supplies the
provider/model/persona. Data lives in the `jazz_data` volume, one Jazz home per
chat under `/data/chats/tg_<chat_id>/`: that chat's agent in `agents/`,
transcripts in `history/` (**plaintext JSON**: treat the volume as sensitive),
memory in `memory/`, reminders in `reminders/`. The bridge's own cross-chat
stores (`tg-tz.json`, `tg-usage.json`, `tg-sessions.json`, …) and the seed
`telegram` agent stay at the top of `/data`.

## Rate limits

Every outgoing Telegram API call (`sendMessage`, `sendPhoto`, message edits, the typing
indicator, …) goes through one dispatcher (`telegram-dispatch.ts`):

- A confirmed 429 (an actual response from Telegram, not a dropped connection) is retried
  using the server's `retry_after`, up to 3 attempts and 60 seconds of cumulative wait. A
  network failure is never retried: the request's outcome at Telegram is unknown, and
  retrying could send a duplicate message.
- The cooldown from a 429 applies to every chat, not just the one that got limited,
  since Telegram's rate limit is bot-wide.
- Calls to the same chat are queued and land in the order they were issued, even while
  one of them is mid-retry.
- Live progress (the "Working…" bubble edits) and the typing indicator are best-effort:
  they're dropped on a rate limit rather than retried, since a stale status update is
  worse than a missing one. The actual answer is a separate `sendMessage` call and always
  goes through the full retry path.
- HTML answers fall back to plain text only when Telegram rejects the rendered HTML
  itself (malformed entities, too long, …): never for a rate limit, which the retry
  already covers.

## Webhook mode

Long-polling (default) needs no public endpoint. For a webhook, expose the bridge
over HTTPS and set `TELEGRAM_MODE=webhook`, `TELEGRAM_WEBHOOK_SECRET`
(`openssl rand -hex 32`), and `TELEGRAM_WEBHOOK_URL=https://your.host/telegram/webhook`.
Add a `ports:` mapping to `docker-compose.yml` to expose the port. The bridge calls
`setWebhook` on startup and verifies Telegram's secret header.

## Updating Jazz

The image builds Jazz **from this repo's source** at `docker compose up --build`
time, so the deployed version is pinned to the checkout's commit. It does **not**
update on its own. To update manually:

```sh
cd <repo> && git pull origin main
cd packages/telegram-bot/src && docker compose -p jazz-telegram up -d --build
```

**Hourly auto-update:** `auto-update.sh` moves to the newest release tag
(`vX.Y.Z`) once one is published, rebuilds only if it changed, and rolls back if
the new build fails to build or isn't healthy. It never moves backwards. Set
`JAZZ_DEPLOY_BRANCH=main` in the cron entry to follow every merged commit on a
branch instead. Install it (as the deploy user):

```sh
(crontab -l 2>/dev/null; echo "30 * * * * $HOME/jazz/packages/telegram-bot/src/auto-update.sh >> $HOME/jazz-autoupdate.log 2>&1") | crontab -
```

**Sending yourself a message:** `notify.sh` posts one message to the first allowed
chat, reading the token from this directory's `.env`. It starts no run and calls no
model, so it costs nothing and works even while the agent is busy or down:

```sh
./notify.sh "backup finished, 41 GB, no errors"
./long-job.sh && ./notify.sh "done" || ./notify.sh "FAILED ($?)"
```

Anything on the host can use it: scripts, cron, a finished job, you at a shell.
`auto-update.sh` uses it to report failures. See
[Chat platforms: sending yourself a message](../../docs/surfaces/chat.md#sending-yourself-a-message).

**Run logs:** every turn appends an NDJSON record of the jazz event stream to
`<JAZZ_HOME>/logs/runs/<conversation>-<timestamp>.ndjson`, written as the run
happens rather than when it finishes, so a run that times out still leaves a
trace. Each line carries elapsed time, token deltas are collapsed into one line
per stream with a character count and duration, and the last line is the outcome
with the number of model rounds. The newest 200 runs per bridge are kept.

**Bridge log:** the bridge itself writes one JSON object per line to
`docker compose logs`: each run's spawn, time to first event and first model
output, exit code and duration, timeout kills, mid-turn messages, rate limits
and poll backoff. Conversations appear as a `chat` hash, never a chat id;
`jazz-chat <chat_id>` prints a chat's hash, and `runId` matches the run log's
first line. `JAZZ_BOT_LOG_LEVEL=debug` adds per-event lines. The lines are listed
in [Troubleshooting](../../docs/troubleshooting.md#a-chat-bridges-own-log).

Anything needing a human is also sent to the bridge's own chat via `notify.sh`,
because a cron failure that only appends to a logfile is invisible: a
checkout left on a feature branch silently skipped every update for over two
weeks before anyone noticed. Before moving the checkout, to a release or to the
`JAZZ_DEPLOY_BRANCH` branch, the script stashes tracked edits (untracked files
such as a local `docker-compose.override.yml` are left alone) and reports both the
stash and any commits that exist only on that box by name, so nothing goes quietly
missing.

It tracks releases by default; `JAZZ_DEPLOY_BRANCH=main` is the bleeding edge. The
health-gated rollback guards against a bad build either way. Check
`~/jazz-autoupdate.log` for the run history.

## Security notes

- Only `TELEGRAM_ALLOWED_CHAT_IDS` are answered; everyone else is ignored.
- Each allowlisted chat's agent runs as **its own Unix user**, in its own Jazz
  home. See [Per-chat isolation](#per-chat-isolation).
- The agent ships with the **full toolset**: filesystem (incl. write/delete),
  `execute_command`, git (incl. push), HTTP, and web search, and runs
  **without a human in the loop**. `JAZZ_APPROVAL_POLICY` is the gate: at the
  default `low-risk`, higher-risk actions (shell, delete, push, …) are
  auto-declined; raise it to `high-risk` only if you understand that a prompt
  (or prompt injection) could then run arbitrary commands on the host. Trim the
  toolset in `${JAZZ_HOME}/agents/telegram.json` if you want a smaller blast
  radius - the bridge writes it once and never overwrites it.

## Per-chat isolation

Allowlisting two people does not make them safe from each other. Everything an
agent knows about you: the transcript of every conversation, its memory notes,
your reminders, the API keys in `secrets.json`, the mail account and GPG key
`himalaya` and `pass` were set up with: is on one disk, and a Jazz agent has
`read_file` and `execute_command`. A filename prefix does not stop a tool call.
So each chat gets a Unix user instead.

**What the container does.** The bridge supervises as root; each `jazz run` is
dropped with `setpriv` to a uid minted for that chat the first time it messages,
and pointed at its own Jazz home:

```text
/data                           root:<operator>  2751   bridge stores; enterable, not listable
/data/chats                     root:<operator>  2751   enterable, not listable
/data/chats/tg_<chat_id>        <chat>:<operator> 2750   that chat's whole Jazz home
/data/chats/tg_<chat_id>/…      <chat>:<operator> 0640   everything its agent writes
```

`JAZZ_HOME`, `HOME`, `XDG_*`, `GNUPGHOME` and `PASSWORD_STORE_DIR` all move
inside that home, so mail, calendar and `pass` are per chat too. Chat uids are
deliberately **not** in the operator group, which is what makes the group bits
one-way: the operator reads every chat, no chat reads another, and the setgid
bit on each directory is what keeps the operator's access working as agents
create new files. Personas stay shared and read-only; provider API keys still
come from the environment, so every chat can still call the model. Nothing else
from the bridge's environment reaches a run: the bot token, webhook secret and any
other variable not on the allowlist in `bot-shared/src/child-env.ts` are left out.

**Who can read what on the host.** The operator group is whatever group owns the
data directory. A Docker named volume is `root:root` under `/var/lib/docker`,
which no non-root account can enter: fine, but you need `sudo` to look at your
own data. To read it as yourself, put it on a bind mount you own:

```sh
sudo mkdir -p /srv/jazz-telegram/data
sudo chown root:$(id -gn) /srv/jazz-telegram/data
sudo chmod 2750 /srv/jazz-telegram/data
```

then point the compose `volumes:` entry at it. Only your group reads anything
under it. (Host root still can, as always: a container cannot defend against
the machine it runs on. `userns-remap` on the Docker daemon is the next step if
that matters, and it is a daemon-wide setting.)

**Migrating an existing deployment.** A bot that has been running has one shared
home with everyone's state in it. Move it in: the script prints its plan and
changes nothing until `--apply`:

```sh
docker compose exec jazz-telegram bun /app/packages/telegram-bot/src/migrate-isolation.ts --operator <your_chat_id>
```

`--operator` is the chat that inherits what was never per-chat to begin with:
`secrets.json`, the mail/calendar config, the GPG keyring and the `pass` store.
Re-run with `--apply`, then `docker compose restart`.

**Turning it off.** `JAZZ_BOT_CHAT_ISOLATION=0` puts every chat back in one
shared home under one uid. Isolation also stays off automatically when the
bridge is not root, since switching uid needs the privilege: the startup log
says which mode it came up in.

### If the allowlist is only you

Then there is no second person to sandbox from, and the stronger setup is the
simpler one: run the whole bridge as _your_ user, with the data owned by you
and nothing for anyone else.

```sh
# in .env
JAZZ_BOT_RUN_AS=1000:1000        # your own `id -u`:`id -g`
```

Chown the volume to match before the first start, then `docker compose up -d`.
The entrypoint sees it is not root, puts `/data` at `0700`, runs everything
under a 077 umask, and says so on startup. Per-chat sandboxes are off, because
switching uid needs a privilege an ordinary user does not have, and they would
buy nothing with one person on the allowlist.

### What none of this protects against

Anyone with **root, `sudo`, or membership of the `docker` group** on the host
reads all of it, whatever the uid and modes say: `sudo cat` gets the volume
directly, and `docker exec … cat /data/secrets.json` does not care that the
file is 0600: the daemon runs as root. The docker group is root-equivalent by
design.

So on a machine other people administer, the boundary is the machine, not the
container. If the transcripts, `secrets.json`, mail account and GPG key in
there should be yours alone, run the bot on a host where you are the only
admin, and treat anything already stored on a shared box as having been
readable by every admin on it.
