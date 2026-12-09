# Changelog

## 0.9.1 — 2026-12-09

### The boot path no longer fills windows that are not on screen

Measured on a WalnutPi 1B (4×A53, `dsh --profile tvision` from `~`): the path to
the first frame was 28 s, and three things in mount were on it that the first
frame never reads — the Sessions window's first fill, the Project index walk,
and the workspace watcher:

- **Sessions filled at mount.** `refreshSessions()` lists the store (a scan of
  every project directory) and then reads up to `SESSION_TITLE_LIMIT` (40) logs
  for titles; moving the store aside was worth ~1.2 s of the boot on that board.
- **The index walked at mount.** Up to 4000 entries of `readdirSync` before the
  first frame, for the F7 window.
- **`fs.watch(root, { recursive: true })` started in mount.** The native
  recursive watch has no exclusion list, so from `~` it registered an inotify
  watch on every one of 43k directories (a second of A53 time, and an ENOSPC
  risk against the per-user watch budget) for a tree that is not a project.

Now all three wait `POST_BOOT_WARMUP_MS` (1.5 s) after mount, and a home-directory
root is never watched (the index still refreshes after every file-mutating tool,
so the Project window stays honest). Later refreshes are unchanged. With V8
compile caching and `hmr` off on the same board this is 28 → 17.4 s; the
remaining time is the harness's module graph (3831 files), not the desktop.

### A plugin's stderr no longer paints over the grid

The DeepSeek provider reports every successful `/models` load with
`console.error` — `dsh-llm-deepseek`'s listing cache has no console exporter for
`ctx.logger`, so its info callback writes to stderr directly. On the pty tvision
runs on, stderr is the same device as stdout, so the line landed in the middle of
the alternate screen. The renderer repaints only changed cells, so it could sit
there until a full repaint — and the ten-minute listing refresh brought it back:

    [llm-deepseek-api-key] model listing from https://api.deepseek.com/models loaded 2 model(s), skipped 0 row(s)

`src/term/stray-output.ts` now takes `console.*` and `process.stderr.write` for
exactly the lifetime of the alternate screen — both the resume splash and the
desktop — splits what was written into lines, and hands them to `ctx.logger`.
The shell gets stderr back on teardown, tvision's own error lines are written
after the restore, and a logger exporter that writes back to console cannot
recurse. The guard is generic: any plugin that logs to stderr during a session
is covered, not just this message.

The boot-path change above was verified with a real `dsh --profile tvision` boot
under an 80×24 pty on three boards (frames below). For this release, L0 grew to
855 tests; the guard was also checked against a real `ModelListingCache` load —
the exact line was captured, not printed — and a headless-terminal replay showed
the pre-guard grid carrying the line while the guarded grid did not. The pty
rungs (L1–L3) could not run in the authoring sandbox (no pty devices) and remain
to be run from a normal shell.

## 0.9.0 — 2026-11-28

### MCP tools as ordinary tool cards, and the question dialog's producer back

Two rows the profile was missing, both found by comparing the composed tree
(`--dump-config`) against what the desktop already assumed it had:

- **MCP is mounted, with no servers.** `@deepseek-ai/dsh-mcp-manager` joins the
  profile with `servers: {}` and `credentials` injected, so `${credential:REF}`
  works in a server's command, env, url, or headers. Configure a server in the
  profile patch and its tools reach the model as `mcp__<server>__<tool>` —
  ordinary tool cards in the transcript, drawn by a desktop that has no idea
  what an MCP is. A patch replaces the whole `servers` map, so a deployment
  keeps every server in the one block; `docs/MCP.md` has the stdio and
  Streamable HTTP forms and the limits. Breakpoints need no new code: an
  `mcp__*` rule is a `tools/pre-execute` gate like any other.
- **`tool-ask-user` is inserted again.** The desktop has always answered
  `user-questions/request` and drawn the dialog, but dsh-base stopped mounting
  the row that produces those requests — verified absent with `--dump-config`
  on 0.2.2-rc.5 — so plan mode's own prompt named a tool the model did not
  have. The row that once failed the boot as a duplicate id is now the one that
  puts the producer back.

The rule that splits MCP from the rest of the Web preset's extras is now in
DESIGN.md, because it is the kind of decision that looks arbitrary next to a
list of names: tvision takes a *protocol* whose results it can already draw
and leaves the *product surfaces* (schedule, office, present, the plugin
market) whose work would have no window to be seen or managed in. The same
rule is why PTC stays off: folding many calls into one code execution hides the
step-by-step stream this interface exists to show.

The wire rung grew the scenario this needed. The mock asks a structured
question; the pty script answers it in the desktop's dialog (Right moves off
the default to Amber, Enter submits); the run asserts both that the dialog
rendered and that `selected:["Amber"]` arrived as the tool result — the first
end-to-end cover for a seam that until now was only a unit-tested promise.

Verified: typecheck and 847 unit tests, the 18-scenario pty sweep, the
real-profile mount, and all 24 wire checks — the last including the new
question-dialog assertion on a real terminal.

## 0.8.4 — 2026-11-25

### A saved default stays visible until the restart that applies it

`/model` saved a new default and the status cell kept showing the old route
with no trace that anything had changed — the notice went by, and the corner
looked exactly as before. Two causes, one of them older than the picker:

- **The transient notice never expired.** `notify()` recorded an `until` and
  nothing ever read it. The status line gives the notice the left of the row
  and *charges its width to the metric cells*, so every notice — copy
  confirmations, errors, model switches — silently evicted the right-hand
  cells until the next notice replaced them. The notice now clears on expiry
  and repaints the row it was holding; the read path also honours the
  deadline, so a frame landing between expiry and the timer's turn sees
  nothing stale.
- **The reminder is standing, not transient.** A default saved this session
  rides the status cell as `deepseek-flash →glm-5.4↻` in the warning tone
  until the restart applies it, at which point the running route *is* the
  default and the reminder retires itself. The picker agrees: the pending row
  is marked `↻ · default after restart`, and its title reads
  `Model — <running> →<pending> on restart`.

The picker's "current" is now what the agent is **running** (`agent.options`),
not the configured default. The two diverge for the rest of a session after a
save, and the status bar reads the former — so the picker did too, or the two
surfaces disagreed about which route was live.

Verified in a real pty: after the notice expired the cell read
`│ ↑0 ↓0 │ deepseek-official/deepseek-flash →glm-5.4↻`, with the profile
holding `zai/glm-5.4`. L0 847 tests, L2 mount, L3 all 23 wire checks.

## 0.8.3 — 2026-11-24

### `/model` is a picker: switch the route from inside tvision

GLM-5.4 shipped, and the model was a read-only label — `/model` was the
harness's own command, which the desktop passed through and printed. With a
catalog the composition can describe, the desktop claims the name:

- **A window lists every registered route**, the running one marked `●` and
  named in the title; Enter switches to the row under the cursor and persists
  the choice as the profile's default — the same `saveSelection` the web
  Models page makes, so the two front ends agree and the choice outlives the
  session.
- **The catalog comes from the runtime**, not from a list we maintain:
  `llm.listProviders()` × `listModels()`, with the services read on demand the
  way `listSkills` reads the skill registry — a composition without them still
  mounts, and `/model` stays the harness's read-only command there.
- **Two truths the picker states out loud.** The running route does not change
  mid-session, so the notice says the default *applies from the next boot*
  (the title keeps naming what is running now). And a save the runtime refuses
  — a `--patch` overlay owns the row, say — is reported as that, not
  swallowed.

Two things learned the hard way, both now load-bearing: the provider list is
`{id, name}` records, not ids (a first cut passed objects where ids belonged
and listed nothing); and the config editor deletes a profile row whose value
equals the inherited default, which is correct and looked like a lost save.

### The child-transcript title carries both names

dsh 0.2.2 names subagents (`agent-1`, `reviewer/checker`), and 0.8.0 made the
child window's title prefer that name — which dropped the delegation label the
reader remembers asking for, and tripped the wire rung's subagents check. The
title now reads `Subagent — agent-1 · Delegate a scoped reply`: the name first,
because it is what `send_message` and every receipt address; the label beside
it, because it is what the reader asked for. One of the two when there is only
one.

### GLM-5.4 in tvision

The route is composition, not code: dsh-base mounts `llm-pi-ai` dormant, and a
profile supplies the provider profiles. The tvision profile has none, so the
`zai` route — however it is configured for the web profile — never registered
there. The README now shows the `llm-pi-ai` block to add (the glm-5.4 entry
with its 1M context and image input), after which `/model` lists
`zai/glm-5.4` beside every other route.

## 0.8.2 — 2026-11-24

### A resume boot paints before the agent exists

`--resume` used to show nothing until the harness raised `agent/created`, and
a resumed agent appears only after the store opens the log. For a busy lock,
a very large log, or an id the store has never heard of, that wait could run
tens of seconds or forever — which reads as a hung terminal, because it is
one. Measured: a synthetic 20k-event session produced no agent in **95
seconds** (the process idle in `kevent` the whole time — an evented wait, not
a busy loop), and an unknown id waited forever with zero feedback.

The splash owns the screen first:

- **A status line paints immediately** — "resuming \<id\>" with a running
  elapsed count, and a watchdog line after five seconds that names the honest
  causes (a busy lock, a very large log).
- **Ctrl+C works for the whole wait** and restores the terminal, including the
  alternate screen — SIGINT is fielded until the desktop takes over.
- **An unknown id fails in seconds, not forever**: three seconds in, the
  sessions service is asked whether the id exists; when it does not, the boot
  says so, names the DSH home, and exits 1. Verified in a real pty: 4 seconds
  end to end, screen restored.
- When the agent does arrive, the splash dismisses and the desktop paints as
  before — a normal resume still mounts in ~4s, L2 still green.

Two findings recorded for upstream, both outside this profile's reach: the
runtime's agent creation can stall indefinitely on the event loop for some
sessions (the 95s sample shows the idle wait), and a bundled plugin that
waits for a service a TUI never provides (`dsh-session-superagent`'s panel
waiting for `webServer`) logs a pending warning on every boot of a profile
that carries it.

## 0.8.1 — 2026-11-24

### Copy and paste, three ways

Mouse reporting took the terminal's own drag-select away (Shift recovers it),
so the app now owns the gesture end to end:

- **Drag over the transcript to select.** A press anchors, a drag extends,
  the selected rows flip colours, and a click — a press-release that never
  moved — selects nothing. Escape drops the selection. This needed one fix in
  the window manager itself: interior drags were dropped on the floor, so a
  selection could anchor but never extend.
- **Ctrl+C copies when a selection is fixed, and still interrupts when one is
  not.** The copy lands in two places on purpose: a session clipboard that
  Ctrl+V pastes no matter what the terminal supports, and an **OSC 52** write
  that offers the same text to the system clipboard — on iTerm2, kitty,
  WezTerm, and Alacritty the next ⌘V anywhere works. (Terminals that honour
  OSC 52 may ask once before allowing it.)
- **Ctrl+V pastes the session clipboard** into the composer, newlines and
  all. With nothing copied it says so and points at the terminal's own paste
  key. The terminal's native paste (⌘V / Ctrl+Shift+V) keeps arriving as
  bracketed paste regardless.
- Shift+drag plus the terminal's own copy (⌘C) remains available beside all
  of this — that path bypasses the app entirely.

Verified: 841 unit tests (a selection suite, the Ctrl+C priority over
cancelling, the OSC 52 bytes, the paste round trip), the 18-scenario pty
sweep, and a live terminal run that dragged, copied (OSC 52 in the capture,
`Copied 16 rows` on screen), and pasted the rows back into the composer.

## 0.8.0 — 2026-11-24

Adapted to dsh **0.2.2-rc.5**, plus the first full review of the interaction
logs from three weeks of real use.

### The dsh 0.2.2 adaptation

- **Every `@deepseek-ai/*` pin moves to `0.2.2-rc.5` — all 46 of them this
  time.** The 0.7.x bumps touched `dependencies` and `peerDependencies` but
  never `devDependencies` (28 pins), and with `legacy-peer-deps` npm resolves
  that drift by silently installing the *older* version for the overlapping
  set: the tree boots, typechecks against stale types, and the first symptom
  is a missing export at profile boot. A new guard (`tests/deps.spec.ts`)
  pins the rule — every section agrees, and the `dsh-*` family stays exact —
  so the next bump cannot recreate the afternoon that found this.
- **`agents.roots()` became `agents.get(id)`** — the registry is a named tree
  now (`list_agents` returns `{name, status, description}`); the lookup by id
  we needed is a first-class method.
- **Subagent names are surfaced.** dsh 0.2.2 assigns sibling-unique names
  (`reviewer`, `reviewer/checker`) and writes catalog payload v3; the fold
  keeps the name beside the child, and the Subagents window and the child
  transcript title prefer it — the name is what `send_message` and every
  receipt will say. Pinned by the golden fixture, now in the v3 shape.
- **`engines.dsh` narrows to `>=0.2.2-rc.5 <0.3.0`.** 0.2.2's internal
  packages cross-import new exports (`AgentModel`), so one build can no
  longer span 0.2.1-era and 0.2.2 runtimes; a stale shell resolving an older
  dsh now gets a clean gate refusal naming the version instead of an import
  crash. L2b in the ladder automates exactly that refusal.
- New host-provided peer `@deepseek-ai/dsh-error` carries a dev copy, like
  every other runtime-provided peer.

### What three weeks of interaction logs say

`scripts/log-audit.py` (new) aggregated every session log in the tvision cwd:
70 sessions, 257 real turns. The findings that changed code:

- **Real usage was clean** — zero model errors, zero interrupts on human
  turns; every error turn in the corpus was a leftover `wire-*` verification
  session polluting the real home. The sandbox-home default from 0.7.1
  stopped new ones.
- **The deep seams earned their keep**: plan mode 15×, delegation 17×,
  background jobs 119 registrations, all on the cheapest model. Median turn
  under a second; the longest ran 282s across 34 steps, which is what the
  running indicator and streaming cards are for.
- **Fold coverage held against the real corpus**: the highest-volume events
  we do not render (`agent/inbox/spliced`, `system/message`) are queue
  surgery and system-prompt delivery — plumbing whose content arrives again
  as the events we do render. Nothing a reader missed.
- Mid-turn submits go through `agent.steer` and surface immediately as user
  rows — verified in code and in the corpus.

Verified: L0 832 tests (the guard and the v3-name fixture included), L2
mount, L2b refusal, L3 all 23 wire checks — the delegation check green against
the real 0.2.2 event shapes.

## 0.7.1 — 2026-11-02

Three refinements from a live session screenshot, all about respecting the
screen the reader actually has.

### The command a tool ran is no longer cut twice

A tool card's summary truncated its command to a fixed 60 columns and *then*
fitted it to the card, so a 100-column window still showed at most 60. The card
now asks for exactly the room it has, and the width rides through the argument
recursion (where a first fix silently dropped it).

### Consecutive tool cards pack together

A run of tool calls is one operation being scanned, not a list of separate
ones: no blank row between consecutive cards, the way a shell transcript packs
its commands. Every other kind boundary keeps its air.

### The composer is multi-line, the way Claude Code's is

The box edits a buffer with explicit newlines, soft-wrapped at the window edge:

- **Enter submits; `\`+Enter breaks the line** (Alt+Enter and Shift+Enter too),
  and a paste keeps its breaks.
- **The block grows with the content** up to 40% of the pane, then scrolls
  inside itself with `↑n`/`↓n` markers — a long draft never shoves the
  transcript off the screen.
- **Up/Down walk the display rows** while the buffer spans more than one —
  wrapped or broken alike — and fall through to the history while it does not,
  so the common case is unchanged.
- **The readline keys went line-wise** (Home/End, Ctrl+A/E, Ctrl+U/K, Ctrl+W):
  on a single line every one coincides with the old whole-buffer behaviour, so
  nothing anyone already types changed; on a broken line they act on the line
  the caret is on, and Ctrl+W no longer eats the break.
- The hardware cursor follows the caret onto its display row, and a click
  places the caret by row and column.

Verified at L0 (829 tests, 34 new), L1 (the 18-scenario pty sweep, zero
defects), and a live terminal session that typed a two-line draft through
`\`+Enter, watched the block grow, and submitted both lines.

## 0.7.0 — 2026-11-02

Three strands asked for together — adapt to the *installed* dsh, bring the
text output closer to the web profile, and support the superagent ecosystem —
plus two fixes that only a real shell could surface.

### Adapted to dsh 0.2.1-rc.5 — and to every 0.2.x at once

- **The pins move to `0.2.1-rc.5`** with zero code change; the API surface the
  desktop touches did not move between rc.2 and rc.5. Verified on the full
  ladder: L0 (795 tests), L2 (mount), L3 (all 23 wire checks).
- **One build passes the plugin gate on every 0.2.x runtime.** A stale shell
  on this machine resolves dsh 0.2.1-rc.2 while a fresh one resolves rc.5, and
  the rc.5 pins made the older runtime's gate refuse the plugin outright. The
  gate reads `engines.dsh` first and, when that field exists, decides alone —
  so `engines.dsh: ">=0.2.1-rc.2 <0.3.0"` passes both runtimes without the
  exact-version exemption this profile once needed.
- **`engines.node` relaxes to `>=22.18`.** The `^22.19` floor was inherited
  from the upstream TUI lineage, not required by us; the demo and the full
  suite run on 22.18.

### Markdown parity with the web transcript

The web renders assistant prose as full GFM; a construct-by-construct survey
against tvision's renderer found the real gaps. Fixed — each pinned by a test
named for what the web does with the same source:

- **Setext headings.** `Sub` + `---` rendered as prose followed by a stray
  horizontal rule; it is an h2 now, as GFM and the web read it.
- **Images** render as a named `[img: alt]` placeholder instead of the
  source's literal bang and destination — the terminal's honest stand-in for a
  picture.
- **Link titles** are dropped; **labels parse their own markdown**
  (`[**bold**](url)` bolds) while the shown URL is never re-parsed as
  emphasis.
- **Reference links** (full and shortcut) resolve against definitions
  collected document-wide; unresolved ones stay literal and self-heal — the
  same streaming deviation the web's incremental renderer documents.
- **Autolinks** drop their angle brackets; **hard breaks** (two spaces or a
  backslash above the break) break.
- Deliberate deviations, both recorded in DESIGN.md §5½: footnotes and raw
  HTML stay literal.
- CJK strong before punctuation already worked — our scanner is deliberately
  looser than CommonMark, which is the same problem the web ships a micromark
  extension for.

### dsh-superagent support

[`dsh-session-superagent`](https://npm.im/dsh-session-superagent) is a
tools-only plugin that wakes a live session with a user-role followup, so no
new seam was needed — but the round trip is now pinned:
`tests/golden/superagent.jsonl` records the documented wake shape (the
【主理鱼】 marker, `watch_start` registration, the idle gap, the wake turn,
`watch_ack` settling the item) and the replay asserts each stage renders.
README (EN+zh) explains how to run one against tvision.

### Fixed — found by running verify:all in a real shell

- **The goodbye printed twice on quit.** `requestExit` calls the mount
  disposer directly, and disposing the root fiber then runs the same disposer
  again; the host's dispose had no guard, so the resume hint was written on
  each pass.
- **verify:wire was silent for five minutes** and looked stuck; it now prints
  `boot 1 of 2` / `boot 2 of 2` up front with the expected silence, and the
  byte counts before the checks.
- **The verification ladder stopped minting sessions in the real `~/.dsh`.**
  Every boot creates a session in the home it uses; the rungs now default to a
  repo-local sandbox home, built on demand with the profile linked to the
  checkout — the same shape `dsh plugin add` of a local path produces.
  `--real-home` boots the real home deliberately.
- **pty-wire passed `--dsh-home` as a launcher flag**, which `dsh` hands to
  the app, whose commander rejected it and exited before drawing — the rung
  reported every check missing when nothing was wrong with the app.

## 0.6.0 — 2026-10-17

Adapted to DeepSeek Harness **0.2.1**. The API surface the desktop touches
survived intact — the jobs seam, the four-argument `execute`, every
waterfall, and the session-event map (which only gained the log-only
`job/registered`/`job/settled` pair) — so this adaptation is mostly the peer
gate plus two pieces of ecosystem cleanup.

### The dsh 0.2.1 adaptation

- **The peer gate.** Every `@deepseek-ai/*` pin moves to `0.2.1-rc.2`, so the
  plugin loads on its own compatibility again (the 0.2.0 pins were denied by
  the runtime's exact-version check).
- **The persona, actually applied.** dsh 0.2.0 renamed the system-prompt row's
  `persona` key to `personaPrefix`; the old key composed into the config tree
  but was silently dropped by the schema, so the desktop's custom persona has
  been absent from every prompt since the 0.2.0 adaptation. The patch now uses
  `personaPrefix` — `{{model}}` still resolves (the agent loop provides it),
  and an unknown variable would fail the turn loudly, which the wire rung
  covers.
- **The invariants companion is gone.** dsh 0.2.1 removed the cross-package
  invariants mechanism entirely (the `dsh-invariants` package and every
  sibling's `invariant.*`): the dependency, the `src/invariant.ts` placeholder,
  and its bundle entry are removed.

## 0.5.0 — 2026-10-06

Adapted to DeepSeek Harness **0.2.0**. The break surface was small and is
now verified: the session-event map, the Messages wire, and the four-argument
`execute` are byte-identical between 0.1.7 and 0.2.0, so the fold, the golden
fixtures, and the mock endpoint are untouched.

### The dsh 0.2.0 adaptation

- **The peer gate.** dsh 0.2.0 checks every `@deepseek-ai/dsh-*` peer of a
  plugin against the running dsh and refuses to load it on mismatch (with
  `dsh plugin allow-version` as the explicit escape hatch). Every pin —
  dependencies, devDependencies, peerDependencies — moves to `0.2.0-rc.2`,
  so the plugin loads on its own compatibility again.
- **The jobs seam.** dsh-jobs 0.2.0 rewrote the registry: `list`/`kill` now
  take the owner's **id** (typed `SessionId` in the API; producers register
  with the owning agent's id) instead of the Agent object, the
  `onJobsChanged` visible-set listener is gone in favour of a per-commit
  `events.subscribe`, and `JobSnapshot` became `JobView` (a structural
  superset of what the roster reads, so rows still pass through unmapped).
  The Jobs window re-lists on the lifecycle commits it renders —
  `registered`, `stopping`, `settled`, `removed` — and skips `output` and
  `progress`, which fire far more often than the roster changes.
- The wire rung's job scenario now also kills the background job from the
  Jobs window, covering the new `kill` caller end to end — and writing it
  exposed two latent bugs: the scenario's menu walk never opened the View
  menu (`right` moves along the bar without opening; a `down` was missing,
  and the old check passed vacuously on the transcript card's text plus the
  Project tree's `▸`), and the scripted job slept five seconds, settling
  long before the roster ever showed it. The job now sleeps past the whole
  script and the checks assert the running row and the killed row by their
  roster detail text.

## 0.4.0 — 2026-09-29

Adapted to DeepSeek Harness **0.1.7**, which changed the wire under the
desktop twice over — and the desktop now tells you when it is out of date.

### The dsh 0.1.7 adaptation

- The DeepSeek adapter moved from OpenAI-style `/chat/completions` to the
  **DeepSeek Messages API** (`/v1/messages`, Anthropic-style SSE with
  `content_block` events). The mock endpoint — the wire rung's scripted
  model — speaks the new protocol frame for frame, verified against the
  adapter's own translator. Turn matching now scans user messages
  end-first: the Messages protocol rides tool results, mode notices, and
  injections in user messages, so "the last user message" stopped being
  one thing.
- The `bash` tool gained a required `description` argument (the scripted
  calls carry one), `agent/created` became a waterfall, and the session
  log format bumped to v4 — none of which moved a golden fixture, so the
  fold's shapes are unchanged.
- Every `@deepseek-ai/*` pin moves to `0.1.7-rc.2`, and the new
  transitive peer lands in the closure.

### Update awareness

- The desktop checks GitHub once a day at boot — a status cell
  (`↑0.4.0`) and a one-per-version notice appear when a newer release is
  out. `/update` confirms, hands the terminal to the update command (a
  git checkout is pulled and rebuilt in place; a registry install goes
  through `dsh plugin up`), and restarts into the same session. A failed
  update restarts the current version — a dirty exit never leaves a dead
  screen.

### The workspace as a tree

- The Project window shows the index as a **folded tree**: directories
  first with ▸/▾ markers, files after them, two spaces of indent per
  depth, collated case-insensitively. Enter opens a directory or
  references a file into the composer; a mid-session refresh keeps the
  user's own folds, and a fresh index opens exactly the root level.

### Small

- The About window names its author.

## 0.3.0 — 2026-09-27

The interactive seams close: every way the harness asks a human
something — or a human asks the harness — now has a first-class
character-cell surface.

### Subagents, visible

- **A delegated child is a window, not a buried tool card.** The parent
  session's `subagent/catalog` events fold into a registry; the child's
  own session rides the same event firehose into its own document; live
  start/end events flip running markers. The Subagents window lists the
  catalog, and Enter opens the child's transcript — the parent's
  conversation and the child's in overlapping framed windows at once,
  which is the thing a line renderer cannot do. A child that ran before
  this boot loads lazily through the same primitive resume reads.
- **Escape dismisses a raised panel** — the Borland reflex, asked-for by
  name (`dismissable`), never the desktop itself, and never past a
  composer holding a draft.

### Plan mode, end to end

- **The review dialog renders the plan as the markdown it is** —
  heading ladder, lists, quote bars — instead of a flattened `# heading`
  on screen.
- **Questions take free-text answers**: every question offers `Other…`,
  and the typed text rides the contract's `custom` field back — which is
  what "keep planning, and here is why" was missing.
- **Plan mode is visible and memorable**: the prompt reads `dsh plan>`
  across turns, and the Plan window keeps the latest presented plan
  readable long after the dialog that judged it closed.

### Skills and cross-session references

- **The workspace's skill catalog is browsable and callable**: a Skills
  window (user-only entries marked), `/`-completion over the catalog,
  and a `/name` line that loads the body and injects the canonical
  skill-invocation message — the official semantics, which no
  in-process host was providing.
- **`@`-mentions reference other sessions**: the bundle patch composes
  `dsh-session-reference`, the `@`-completion offers candidates labelled
  by their titles, and the inserted canonical mention makes the harness
  attach a bounded read-only snapshot. The transcript folds it in as
  `Recall`-labelled context, never in the user's voice.

### Under the hood

- The wire rung tells the whole story now — twelve scripted turns
  through the real harness, 22 checks, including delegation, plan
  review with typed feedback, the Skills window, and a resume boot that
  must show its history on screen.
- The startup grammar, the mutation reader, and the diff metadata
  branches gain unit pins; BRIEF's risk table says what is true today.

## 0.2.0 — 2026-09-25

The transcript stops being a printout and starts being a terminal worth
reading, and the desktop claims two of the harness's decision seams.

### Markdown that carries meaning

- **GFM tables render aligned** — columns measured to their widest cell,
  alignment read off the delimiter row, a dim `│` between columns — and
  stack as `header: value` cards when the measure cannot hold them
  (`1aa1703`).
- **Inline code wears the palette's code colour** instead of an inverse
  bar (`d685968`); the `marked` dependency is gone — the renderer is
  hand-written and streaming-safe (`b0fb0ba`).
- **Headings render as a colour ladder** on a new `heading` palette
  role: `##` underlines as a section, `###` stands plain, deeper levels
  dim — the literal `###` never reaches the screen (`b2c541a`).
- **Bare BMP emoji cost one column, not two** — the Unicode-9
  reclassification meets real terminals, and a `☔` column no longer
  shears its table (`8751af5`).

### Breakpoints

- `/breakpoint bash(rm *)`, Ctrl+B, a Breakpoints window, and a
  hold/run/deny dialog: the desktop claims `tools/pre-execute` so a
  matching tool call stops before it runs (`7e74529`, `5523d74`,
  `9e67748`).

### The harness contract, honoured further

- **The status bar reads the token-meter projection** — the same replay
  compaction reads — gaining the cache column (⇄) and the
  provider-reported context pressure (`02cff8e`).
- **`/attach` carries files to the model as durable attachments** —
  content-addressed, byte-exact, riding exactly one message; the model
  receives the file, not a path it has to be trusted to open
  (`b233bed`).
- **A resumed session boots with its history on screen** — constructor
  seeds never ride the session/event firehose, so mount folds them
  through the same path live events take (`75369d4`).
- **`/quit` leaves through the same door Ctrl+Q uses** (`131fe2f`).

### Under the hood

- The recording pipeline (the README gif and the five skin stills) no
  longer tears frames, splits CJK glyphs across chunk boundaries, or
  loses 1px borders to pre-scaling (`d870d14`, `0eeb8e5`).
- A four-angle review (reuse, simplification, efficiency, altitude)
  consolidated the local-command registry into one table, narrowed the
  projection snapshot to the two units it consumes, and switched
  `/attach` to the store's byte-level commit (`131fe2f`).

## 0.1.0 — 2026-09-16

First public release: the character-cell window manager itself — an
original cell-grid compositor with overlapping framed windows, a Borland
menu bar, function keys, mouse dragging, five skins, and a transcript
that folds the harness's session events as they stream.
