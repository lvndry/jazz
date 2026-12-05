---
description: "The visual language of the Jazz terminal interface: one mark, one accent, six hues, and the rules that decide every case not covered explicitly."
---

# Interface Design

The visual language of the Jazz terminal interface: one mark, one accent, six
hues, and the rules that decide every case not covered explicitly.

Jazz is a conversation, not an instrument panel. The answer is the point and
everything else is apparatus, so the design is measured against legibility
rather than density.

The tables below are generated from the modules that define them: run
`bun run docs:design` after changing [`theme.ts`](../../packages/cli/src/ui/theme.ts) or
[`glyphs.ts`](../../packages/cli/src/ui/glyphs.ts). A design document that restates hex
values by hand starts drifting the first time someone tunes a colour, and a
drifted design doc is worse than none.

---

## What is shipped, and what is specified

This document covers both, and says which is which.

**Shipped.** The fullscreen single-column layout, live zone, approval card,
renderer-neutral prompts, in-app history search, both **house-palette** variants,
ten selectable built-in theme families (each with dark and light variants), and the
glyph and emphasis rules are in the code and under test. Unsupported terminals use the
append-only interface; an OpenTUI startup failure or an Ink-only workflow hands
the session to the complete legacy interface rather than leaving an inert frame.

**Still staged.** Search finds and browses persisted session matches, but does
not yet reopen a selected historical session. Copy-out and the command palette
are intentionally absent from the key legend until their actions exist.

---

## The two laws

### Colour is semantics

Every hue answers the question _"what is this?"_: who is speaking, is this a
tool, did it work, should I worry, is this about to touch my real accounts. That
is six questions, so six hues. Everything else: headings, rules, borders,
labels, timestamps, paths: lives on the neutral ramp.

Six is a set you can hold in your head, which is the point: after an hour in the
app you read colour without deciding to.

Two consequences worth stating, because both were bugs before:

- **Emphasis is not a hue.** Bold text, headings and table chrome get weight,
  not colour. Emphasis does not answer "what is this?", and the accent means
  _live_ everywhere else, so spending it on bold prose would actively mislead.
  Hierarchy comes from stroke weight (`▏▎▍▌`), rule weight (`─ ━`), shade
  density (`░▒▓█`), and indentation.
- **There is one accent.** A full-width neutral band makes a user turn
  findable. The background covers the timestamp and right margin too; the text
  wraps across the available conversation width. Its marker glyph identifies the speaker
  without giving either party a separate colour. Previously brand, warning and inline code were all
  the same amber, so a bulleted list with bold text and a code span rendered as
  a wall of orange.

### Motion is allowed where text is not

While the model is silent the interface may move. That is the one moment when
motion is pure information. The instant a token lands, everything except the
status line goes still, and the only thing changing in the frame is the sentence
being read.

Animation runs at roughly 6 frames per second, and is replaced rather than merely
slowed when there is no TTY: a spinner written to a pipe produces thousands of
junk frames, so headless emits one line per state transition instead.

## Small terminals

The fullscreen conversation supports terminals down to **32 columns by 10 rows**.
Text measures the real viewport width, while the header, footer, and live-work
band give up space before the composer or the last visible transcript row does.
The input suggestion list is windowed around its selection when it cannot fit.

Below 60 columns or 12 rows, an approval fills the viewport, moves the account
into the scrollable details, shows long field values in full, and uses a second
control row for scrolling and the always-allow action. That keeps the action,
account, fields, consequence, and accept/reject controls inspectable without
requiring the former 60×12 layout. Below 32×10 there is not enough room for a
transcript row and those approval controls together: startup uses the classic
inline Ink interface, and a live resize shows a clipped resize hint.

The same classic interface serves every terminal that can prompt but should not
get the alternate screen: `CI` set, `TERM=dumb`, and screen readers
(`JAZZ_A11Y=1`, `INK_SCREEN_READER=1`). Plain output is reserved for
print-and-exit modes (`--no-tui`, `--output raw` or `quiet`) and for sessions
without a terminal. Plain prompts never invent an answer: `ask` reads the next
stdin line and resolves `undefined` at end of input, and menus and confirmations
resolve `undefined`. Commands that cannot work that way refuse up front and exit
`2`.

---

## Identity

The mark is `▞` (U+259E). Two filled squares offset off the grid: syncopation,
which is the actual musical content of jazz, rather than a picture of a musical
note. The ascending diagonal is also the stroke of a **z**.

It is chosen for three measurable properties as much as for its shape:

- **Block Elements is one of only two Unicode ranges with full coverage** in
  Menlo, SF Mono, Consolas, DejaVu Sans Mono and JetBrains Mono.
- It is East-Asian **Neutral**, so it occupies exactly one column in every
  terminal and every locale.
- Modern terminals draw that range **procedurally**, as exact rectangles rather
  than font glyphs, so it tiles seamlessly at any size.

The same range generates the family: `▞▚` for call and response, `▖▘▝` for an
ensemble, `▙▚▖` for a lead voice with the section behind it.

### Wordmark

```text
▄▀▀▄▀▄▄▀▀▄▄▀▄▀▀▄▀▀▄▀▄▄▀▀▄▄▀▄▀▀▄▀▀▄▀▄▄▀▀▄
▞  jazz
   One agent. Every surface. Your rules.
```

The ornament is not decoration and not the name spelled a second time. Upper
half-cells and lower half-cells are two independent rhythmic voices sharing one
line of text: a five-cell figure against a three-cell one, so the pattern never
settles into a square loop.

---

## Glyphs

Two things decide whether a glyph is safe, and both were measured rather than
assumed. **Coverage**, from the `cmap` tables of the fonts people actually use:

| Block                        | Menlo     | SF Mono     | Courier   |
| ---------------------------- | --------- | ----------- | --------- |
| Box Drawing U+2500–257F      | 128/128   | **128/128** | 0/128     |
| Block Elements U+2580–259F   | 32/32     | **32/32**   | 0/32      |
| Geometric Shapes U+25A0–25FF | 96/96     | **14/96**   | 1/96      |
| Arrows U+2190–21FF           | 112/112   | **11/112**  | 0/112     |
| Misc Technical U+2300–23FF   | 117/256   | **7/256**   | 0/256     |
| Misc Symbols U+2600–26FF     | 149/256   | **0/256**   | 1/256     |
| Dingbats U+2700–27BF         | 144/192   | **15/192**  | 0/192     |
| Braille U+2800–28FF          | **0/256** | **0/256**   | **0/256** |

And **width**, from Unicode's East Asian Width data: an _Ambiguous_ glyph
occupies two columns in a CJK-width locale and one everywhere else, so it
silently doubles its footprint.

Three consequences drive every choice:

1. Box Drawing and Block Elements are the only ranges with full coverage
   everywhere. Dingbats (`✓ ✗ ❯`), Geometric Shapes (`◆ ◐ ● ○`), Arrows and
   Misc Symbols (`♪`) are not safe. SF Mono, the default macOS coding font, is
   missing most of them and substitutes a fallback at a mismatched advance width.
2. **Braille has zero coverage in every target font.** Only DejaVu ships it, so
   every braille spinner in the ecosystem is drawn by fallback, which is where
   the familiar right-hand gap comes from.
3. Within Block Elements the _quadrants_ (`▖▗▘▝▚▞▙▛▜▟`) plus `▐ ░` are
   East-Asian Neutral: exactly one column in every locale. The eighth-block
   ladder and shading are Ambiguous, so they appear only where nothing aligns
   beneath them.

Status marks are Box Drawing stubs, so they read as weight rather than as
pictograms: `╺` is heavier than `╴`, which is the distinction being drawn anyway.

<!-- generated:glyphs -->

| Glyph | ASCII | Meaning                                   |
| ----- | ----- | ----------------------------------------- |
| `▞`   | `*`   | the mark                                  |
| `»`   | `>`   | you are speaking                          |
| `╶`   | `-`   | the agent is speaking                     |
| `▐`   | `\|`  | the agent is asking for authority         |
| `╺`   | `+`   | a tool succeeded                          |
| `╻`   | `x`   | a tool failed                             |
| `╵`   | `!`   | needs attention, not broken               |
| `╴`   | `o`   | not started                               |
| `╺`   | `*`   | connected and live                        |
| `╹`   | `+`   | a delegated lane closing                  |
| `▎`   | `\|`  | speaker rail                              |
| `▏`   | `:`   | one level deeper                          |
| `▏`   | `>`   | quoted or subordinate text                |
| `∙`   | `*`   | list item                                 |
| `─`   | `-`   | rule                                      |
| `━`   | `=`   | heavy rule, and the filled run of a meter |
| `█`   | `#`   | context used                              |
| `░`   | `.`   | context free                              |

<!-- /generated:glyphs -->

`packages/cli/src/ui/glyphs.test.ts` enforces this: every character in the Unicode set
must come from a verified-safe range, and the glyphs that were previously
shipping from unsafe ranges are named so they cannot return.

---

## The activity indicator

Five lanes, each resting and then playing a three-step burst on its own period.

The point is that it can **count**. A generalist agent's characteristic state is
several things in flight at once: reaching into a mailbox, a search and a
calendar simultaneously, and a single rotating glyph cannot express that. A
longer period means a longer rest, so the number of moving lanes tracks how much
work is actually happening.

<!-- generated:indicator -->

| Property               | Value                                  |
| ---------------------- | -------------------------------------- |
| Lane periods           | 3, 4, 5, 7, 11 frames                  |
| Burst                  | `▖▚▘`: opening, live, closing          |
| At rest                | `░`                                    |
| Cycle before repeating | 4620 frames, about 13 minutes at 170ms |

<!-- /generated:indicator -->

The periods are pairwise coprime, which matters: a previous version used 4, 6, 3,
4, 6, so the composite looped every 12 frames (about two seconds) and the two
pairs of equal periods were locked together permanently.

Two properties hold for every frame, and both are guaranteed by using periodic
oscillators rather than a cellular automaton: no frame is ever entirely at rest,
and full alignment of all five lanes happens in 3 frames out of 4620. An activity
indicator that can appear frozen is broken.

---

## Palette

Every value has an exact xterm-256 index. The accent is index 45 exactly, so it
is byte-identical over SSH rather than approximated by a downgrade.

<!-- generated:palette-dark -->

| Token             | dark      | Role                                                             |
| ----------------- | --------- | ---------------------------------------------------------------- |
| `canvas`          | `#0B0D10` | the window's own ground                                          |
| `primary`         | `#00D7FF` | live, and your own affordances                                   |
| `agent`           | `#00D7FF` | live agent identity: the same accent, because the glyph says who |
| `accentDim`       | `#00AFD7` | subordinate live content, links, citations                       |
| `link`            | `#00AFD7` |                                                                  |
| `success`         | `#5FD787` | it worked                                                        |
| `error`           | `#FF6B6B` | it broke                                                         |
| `warning`         | `#D7AF5F` | a scope worth noticing                                           |
| `info`            | `#A9B2BD` | on the neutral ramp: info is not a hue                           |
| `selected`        | `#E8EBEF` | primary text                                                     |
| `prompt`          | `#00D7FF` |                                                                  |
| `secondary`       | `#A9B2BD` | secondary text                                                   |
| `muted`           | `#5C6673` | metadata, settled receipts, timestamps                           |
| `reasoning`       | `#00AFD7` | live, but subordinate to an answer                               |
| `toolBorder`      | `#22272E` |                                                                  |
| `surface`         | `#14171B` |                                                                  |
| `surfaceSoft`     | `#14171B` |                                                                  |
| `surfaceStrong`   | `#22272E` |                                                                  |
| `border`          | `#22272E` |                                                                  |
| `borderSoft`      | `#22272E` |                                                                  |
| `syntaxStructure` | `#9B8CFF` | keywords and structure                                           |
| `syntaxValue`     | `#D787AF` | strings, numbers, and inline code                                |
| `syntaxType`      | `#92B4C8` | types and constructors                                           |

<!-- /generated:palette-dark -->

The light palette is not an inversion. The accent has to carry real contrast
against paper, so cyan darkens to a teal that still reads as the same role, and
the syntax tints are re-chosen rather than merely darkened: on paper they have
to separate by hue rather than by lightness.

<!-- generated:palette-light -->

| Token             | light     | Role                                                             |
| ----------------- | --------- | ---------------------------------------------------------------- |
| `canvas`          | `#FBFCFD` | the window's own ground                                          |
| `primary`         | `#00718F` | live, and your own affordances                                   |
| `agent`           | `#00718F` | live agent identity: the same accent, because the glyph says who |
| `accentDim`       | `#005F87` | subordinate live content, links, citations                       |
| `link`            | `#005F87` |                                                                  |
| `success`         | `#116B3E` | it worked                                                        |
| `error`           | `#B3261E` | it broke                                                         |
| `warning`         | `#8A5F00` | a scope worth noticing                                           |
| `info`            | `#4A525E` | on the neutral ramp: info is not a hue                           |
| `selected`        | `#12151A` | primary text                                                     |
| `prompt`          | `#00718F` |                                                                  |
| `secondary`       | `#4A525E` | secondary text                                                   |
| `muted`           | `#767F8C` | metadata, settled receipts, timestamps                           |
| `reasoning`       | `#005F87` | live, but subordinate to an answer                               |
| `toolBorder`      | `#D9DEE5` |                                                                  |
| `surface`         | `#F1F3F6` |                                                                  |
| `surfaceSoft`     | `#F1F3F6` |                                                                  |
| `surfaceStrong`   | `#D9DEE5` |                                                                  |
| `border`          | `#D9DEE5` |                                                                  |
| `borderSoft`      | `#D9DEE5` |                                                                  |
| `syntaxStructure` | `#5B3FBF` | keywords and structure                                           |
| `syntaxValue`     | `#9B2C6F` | strings, numbers, and inline code                                |
| `syntaxType`      | `#2F6690` | types and constructors                                           |

<!-- /generated:palette-light -->

`packages/cli/src/ui/theme.test.ts` asserts contrast against the canvas, perceptual
distance between roles that must never be confused, and that the accent sits on
an exact cube vertex. It forces truecolor to do so, because the rest of the suite
runs with colour disabled, which makes ordinary colour assertions vacuous.

---

## Layout

```text
┌────────────────────────────────────────────┐
│ header   identity · model · apps · context │
├────────────────────────────────────────────┤
│                                            │
│     the conversation, full width           │
│     prose tracks the terminal              │
│                                            │
├────────────────────────────────────────────┤
│ live zone   what is running right now      │
├────────────────────────────────────────────┤
│ input                                      │
├────────────────────────────────────────────┤
│ footer    mode · keys · usage · elapsed    │
└────────────────────────────────────────────┘
```

The conversation header shows the active agent name beside `jazz`, followed by its model and
working directory. The name updates when switching agents with `/switch`. On narrow terminals,
the agent name stays ahead of the model and directory and is clipped when necessary to keep
the context meter visible.

The header places a local model's resolved `host:port` immediately after its model
name. When width is tight, the host drops before the model or health facts. Ollama Cloud models
do not get a local host label.

Usage on the right is billed input/output tokens plus USD, compactly formatted
(`20k/40k $0.26`). It uses a provider-reported charge when available and otherwise
estimates from catalog prices. A known zero is shown; unknown pricing stays omitted.
Mode and spend never drop at a narrow width.

[**interface.html**](../design/interface.html) renders the specified design in full colour ,
the session, approval, subagents, reasoning and search screens, plus an 80-column
variant, with the activity indicator animating. Open it in a browser; GitHub shows
HTML files as source rather than rendering them.

One column at every width. No sidebar, and no breakpoint at which one appears ,
which also removes the collapse behaviour, the two-column reflow, and every
"sidebar hidden" variant.

**The live zone** is a bounded region pinned directly above the input, holding
one row per tool in flight plus the current step of any multi-step task. It is
always in the same place, so "what is jazz doing right now" has exactly one place
to look, and it sits against the input, where the eye already is. The input and
footer are anchored to the bottom, so the zone grows _upward_ and the
conversation yields the rows; typing never moves under your hands.

**The width.** Conversation text, tool calls, reasoning, tables, and code use
the available terminal width, with a two-cell gutter and two cells of right
padding. Rows with timestamps or lane labels reserve space for those labels;
other rows use the full content width. User message backgrounds cover the
whole conversation row.

Settled tool calls show their arguments and up to three lines of result text.
Short receipts share a row; a receipt that exceeds the content width wraps onto
its own rows, so a long command or todo item is readable instead of disappearing
at the right edge. Longer result bodies retain the Ctrl+O expansion affordance.

---

## The approval card

A coding agent asks permission to edit a file you can revert. Jazz asks
permission to send an email, write to a calendar, or post in a channel other
people read. There is no undo, so this is the most consequential component in the
product.

| Rule                                                   | Why                                                                                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| It is a different class of object                      | Whatever the visual language is, this block breaks it in one deliberate way. It must never look like another log line    |
| It names the real account, verbatim                    | Not "your calendar": the actual address. The trust argument is that Jazz always says which real-world object is in scope |
| Every resulting field, before you commit               | Title, exact time with timezone, every attendee, which calendar. Nothing discoverable only after pressing enter          |
| Irreversibility stated in prose                        | A sentence, not an icon                                                                                                  |
| It reads as a decision, not a fault                    | Red belongs to things that already broke; colouring a choice like an error teaches people to dismiss errors              |
| It animates in, then holds perfectly still             | Persistent motion reads as pressure, and pressure on an irreversible choice is a dark pattern                            |
| Controls sit outside the data frame                    | The card is what will happen; the line beneath is what you can do                                                        |
| Reject is as available as accept                       | Hiding the alternative is how consent theatre works                                                                      |
| "Always allow" is the least attractive thing on screen | The irreversible convenience option should be findable, never inviting                                                   |
| A distinct glyph for asking versus speaking            | `▐` asking, `╶` speaking: one codepoint carrying a real semantic distinction                                             |
| On failure, say what did _not_ happen                  | Silence about state destroys trust, and auth failure is this product's characteristic error                              |

Two of these are safety requirements rather than aesthetics. The card opens in a
deny-only state for 250ms, so buffered Enter and always-allow keys are discarded
while Escape remains immediate. Rejection removes the approval card before the
optional guidance prompt appears. Long fields collapse to a 120-cell preview
so a heredoc does not become the whole card; Ctrl+O expands them into a wrapping,
scrolling record, so the tail is still inspectable before you commit.
In Ink, long or multiline fields also offer **View the full request**. It prints
all arguments and the preview patch, then returns to the same unanswered decision.
Opening details never approves the action. Colored patches are parsed after stripping
terminal escapes and rendered with the active theme, preserving line numbers and changes.
When an optional HTTP URL list requires approval, HTTP and web-fetch cards offer only
one-off approval or rejection; they cannot add a host or session exemption.

---

Read-only command panels wrap their body after reserving a column for the vertical
scrollbar. Their summary, including the full tool and group counts in `/tools`,
remains readable at the bottom; scrolling reveals every tool group.

## Reach

### Any 256-color terminal, over SSH

Both accents sit on real xterm cube vertices, so they are byte-identical over a
link rather than approximated. No truecolor is required for anything. Every glyph
is single-width in every locale, so a frame that lines up locally lines up on a
server with a different `LANG`. Animation is quantised to whole cells and
discrete colour steps, so a high-latency link degrades the frame rate and nothing
else.

### No colour

`NO_COLOR` (any non-empty value) switches chalk off at startup (`ui/theme.ts`), which
covers the classic interface, the plain presentation and every `CHALK_THEME` helper,
since Ink renders through the same chalk instance. The fullscreen interface paints
cells itself, so it gets `neutralPalette`: every hue replaced by its place on the
neutral ramp, with weight and shade still carrying emphasis. Plain output reads the
same `CHALK_THEME` tokens as the interactive interfaces, never its own hues.

### Cutting-edge terminals

Terminals such as Warp, Ghostty, kitty and WezTerm offer capabilities Jazz can
detect and use, but never depends on: synchronized output so a frame composites
atomically instead of tearing; procedural block rendering, where the mark, meters
and rails are drawn as exact rectangles that tile seamlessly; OSC 8 hyperlinks so
paths and sources are clickable; the kitty keyboard protocol for real modifier
chords; and desktop notifications when a long run finishes while you are in
another window.

Turn all of them off and the design is unchanged in structure.

### Mouse and scroll

Wheel scrolling is on in the fullscreen interface so a long transcript can move
without arrow keys. OpenTUI does not expose wheel-only mouse reporting: scroll
also replaces the terminal's native click-drag selection with the renderer's own
selection layer. Releasing a highlight copies it immediately and the footer says
`copied` for two seconds; Cmd+C and Ctrl+Shift+C copy whatever is currently
selected. Shift+drag still reaches native selection on many hosts. Copy also uses
OSC 52 where the terminal supports it.

A wheel scroll moves keyboard focus to the transcript, so Up and Down scroll
rather than recall history. A left click on the input band hands focus back to
the composer. Right and middle clicks do not, and neither does any click while a
card is open, because the card owns the keyboard.

Submitting a chat message returns the transcript to the live edge, so the sent
message stays visible even if the reader had scrolled up to inspect earlier turns.

Wheel navigation and Page Up hold a content position while new output arrives.
Earlier reasoning expanding, temporary live rows disappearing, or wrapping after
a resize must preserve that position. End resumes following new output. Main and
inspected child conversations keep independent reading positions. An open card
can temporarily cover the transcript without changing the person's follow
intent; navigating history changes that intent explicitly.

### Headless

Every state carries a word. `ok`, `failed`, `running`, `asking`, `renew`,
`stopped`, so nothing is encoded in colour alone. The interface collapses to a
clean append-only log with one line per state transition, which is more useful in
a CI log than a spinner and is diffable.

The best consequence of designing for headless: **the approval card does not
disappear when nobody is watching: it travels.** The same object, carrying the
same fields and the same named account, reaches you as a band in the terminal, a
message from a bot, or a scoped decision a scheduled run is allowed to make on
its own. It is the one component that has to render in three places, which is why
its content is specified as facts about what will happen rather than as a layout.

See [Surfaces](../surfaces/index.md) for where Jazz runs, and
[Headless](../surfaces/headless.md) for the `jazz run` contract.

Streaming without pacing delivers each provider delta directly, without keeping
a second copy of the answer or updating reveal state. Switching pacing off
flushes any backlog before discarding it; switching it on starts with the next
delta, so text already delivered is never replayed.

Transcript layout owns a compact row index and bounded caches for its active
document. Painting asks for the selected window instead of rebuilding a flat
array of every historical row. Width, glyphs and palette invalidate derived
geometry; switching documents and unmounting dispose their layout instances.
Large individual blocks can still require temporary full-block wrapping.

See [Conversation presentation](./presentation-documents.md) for source ownership,
stream reveal, turn throughput and saved-history migration.

---

## Related

- [Tools and approval](../maintainers/tool-lifecycle.md): how approval decisions are made
- [Context management](../maintainers/context-lifecycle.md): what the context meter measures
- [Delegation](../concepts/agents.md#delegation): what the lanes represent
- [Personas](../concepts/personas.md): where the house voice is defined
- [**website.html**](../design/website.html): the website's design direction ("the terminal, unboxed"): the moodboard with the equalizer hero, the motion language, and the OG/SEO strategy, all animated. Open in a browser; GitHub shows HTML as source
