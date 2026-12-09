/**
 * The DSH plugin: the bridge between the harness and the tvision desktop.
 *
 * Everything DSH-specific lives here. The application (`app/app.ts`) knows only
 * an {@link AppHost}; this module is the one implementation of that interface
 * that talks to a real agent, which is what keeps the desktop testable without a
 * harness and the harness integration readable in one file.
 *
 * Three seams are worth understanding, because they are where a terminal front
 * end either works or fails silently:
 *
 * - **Conversation** is one `session/event` subscription folded into the
 *   document. The agent owns the log; this module only reads it, so a replay
 *   produces the same screen as the live turn did.
 * - **Approvals and questions** are Cordis *waterfall* events, not services you
 *   register with. A front end claims one by returning an answer and delegates
 *   by calling `next()`. Getting this wrong is invisible: the harness fails
 *   closed to `unavailable` and every gated tool call is denied with a message
 *   about a missing approval channel.
 * - **Commands** are invoked as `execute(agent, line, attachments, signal)` —
 *   four arguments, and the signal must be real, because the runtime reads
 *   `signal.aborted` before dispatching.
 * @module dsh-tvision
 */

import { basename, dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { createUserMessage, type FileBlock, type TextBlock } from '@deepseek-ai/dsh-llm'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ModelChoice } from './app/app.ts'
import { isUserInvocable, renderSkillContent } from '@deepseek-ai/dsh-skill'
import { formatSessionReferenceMention } from '@deepseek-ai/dsh-session-reference'
import type { SkillDefinition, SkillSummary } from '@deepseek-ai/dsh-skill'
import type { ContextPressureProjection, TokenUsageProjection } from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-tools'
import { TvisionApp, WINDOW_IDS, semverNewer, type AppHost, type AttachOutcome, type PendingAttachment, type SessionCandidate, type SkillRow } from './app/app.ts'
import type { BreakpointRule } from './app/breakpoints.ts'
import { ProjectIndex } from './app/project.ts'
import { createProjectWatcher } from './app/project-watch.ts'
import { DEFAULT_SKIN_ID, findSkin, SKINS, skinOrDefault, type Skin } from './kit/skin.ts'
import { ProcessTerminal } from './term/process-terminal.ts'
import { captureStrayOutput, type StrayOutputSink } from './term/stray-output.ts'
import { launchedProfileName, restartIntoSession } from './startup.ts'

export { TvisionApp } from './app/app.ts'
export type {
  AppHost,
  AppInfo,
  AppTerminal,
  AttachOutcome,
  MeterSnapshot,
  PendingAttachment,
} from './app/app.ts'
export { SKINS, findSkin, skinOrDefault } from './kit/skin.ts'
export { VERSION } from './version.ts'

import { VERSION } from './version.ts'

/** Plugin name, as Cordis reports it. */
export const name = 'tvision'

/** Services the plugin needs before it may mount. */
export const inject = ['agents', 'commands']

/**
 * The plugin's configuration, as the profile's patch layer supplies it.
 *
 * Every field is optional so a deployment can override one thing without
 * restating the rest, and so a `!!js` expression in the patch can compute it.
 */
export interface Config {
  /** The session id of the agent this front end drives (default `main`). */
  readonly sessionId?: string
  /** The skin id to start with (default `tvision`). */
  readonly skin?: string
  /** Whether reasoning is initially visible (default true). */
  readonly showReasoning?: boolean
  /** Whether to enable mouse reporting (default true). */
  readonly mouse?: boolean
  /** A line to print once the terminal is released on exit. */
  readonly goodbye?: string
  /** Whether to look for newer releases at boot (default true). */
  readonly updateCheck?: boolean
}

/**
 * The persisted preference shape: the remembered skin and the breakpoint
 * rules. Both default, so a settings file written by an older tvision opens
 * without migration.
 */
const TVISION_SETTINGS = z.object({
  skin: z.string().default(DEFAULT_SKIN_ID),
  breakpoints: z.array(z.object({
    pattern: z.string().min(1),
    action: z.union(['ask', 'deny']),
    enabled: z.boolean().default(true),
  })).default([]),
  update: z.object({
    lastCheckAt: z.number().default(0),
    latest: z.string().default(''),
  }).default({ lastCheckAt: 0, latest: '' }),
})

/** How long to wait after a file-changing tool before re-indexing the workspace. */
export const PROJECT_REINDEX_DEBOUNCE_MS = 1500

/** How many sessions get their title read, since each one costs a log read. */
export const SESSION_TITLE_LIMIT = 40

/**
 * How long after mount before the windows that are not on screen at boot are
 * filled: the session list (a store scan plus one log read per title), the
 * project index walk, and the workspace watcher. None of them is needed for the
 * first frame, and together they were ~2.5 s of an A53 board's path to it.
 */
export const POST_BOOT_WARMUP_MS = 1500

/**
 * Whether a path is the user's home directory. Both sides are resolved first,
 * so a home reached through a symlink still counts.
 * @param path - The project root as configured.
 * @returns True when watching it would mean watching the whole home tree.
 */
export function isHomeDirectory(path: string): boolean {
  try {
    return realpathSync(path) === realpathSync(homedir())
  } catch {
    return false
  }
}

/**
 * Whether an event is a tool result for a tool that could have changed files.
 *
 * A blunt filter on purpose: the alternative is a registry of which tools write,
 * which would go stale the moment a plugin adds one. Re-indexing after a shell
 * command that changed nothing costs one walk; *not* re-indexing after one that
 * added a file leaves the window lying.
 * @param event - The session event.
 * @returns True when the workspace may have changed.
 */
export function isFileMutatingTool(event: { type: string; data?: unknown }): boolean {
  if (event.type !== 'tool/result') return false
  const data = event.data
  if (data === null || typeof data !== 'object') return false
  const name = (data as { name?: unknown }).name
  if (typeof name === 'string') {
    return /^(bash|pwsh|shell|edit|write|str_replace|apply_patch|notebook|create|delete|move)/iu.test(name)
  }
  // A result with a tool-private diff in its metadata came from a writer.
  const meta = (data as { meta?: unknown }).meta
  return meta !== null && typeof meta === 'object'
}

/**
 * The user's home directory, for collapsing workspace paths in the list.
 * @returns The path, or undefined when it cannot be determined.
 */
function homeDirectory(): string | undefined {
  return process.env['HOME'] ?? process.env['USERPROFILE']
}

/**
 * Block for one Enter after a failed update: the desktop is already torn
 * down, the error is on screen, and racing a restart past the reader would
 * scroll it away before it was read.
 */
function waitForEnter(): Promise<void> {
  return new Promise(resolve => {
    if (process.stdin.isTTY !== true) { resolve(); return }
    process.stdin.setRawMode(false)
    process.stdin.resume()
    process.stdin.once('data', () => { resolve() })
  })
}

/** The terminal-mode service a host may use to hand the screen over. */
export abstract class TvisionService extends Service {
  /** The running application, once the terminal is up. */
  abstract readonly app: TvisionApp | undefined
  /**
   * Release the terminal, run `task`, and take it back. Used by anything that
   * needs the screen to itself for a moment, such as an in-place resume.
   * @param task - The work to run with the terminal released.
   * @returns Whatever `task` returned.
   */
  abstract suspend<T>(task: () => Promise<T>): Promise<T>
}

/** What {@link mount} needs. */
export interface MountInput {
  readonly ctx: Context
  readonly agent: Agent
  readonly config: Config
  readonly terminal: ProcessTerminal
  /** Called when the user asks to leave; the launcher owns the exit. */
  readonly requestExit: () => void
  /**
   * The jobs registry slot, filled by mount's `ctx.inject(['jobs'])` and read
   * by the host's `killJob`. Behind a mutable slot so neither side touches a
   * service that may not exist in this composition.
   */
  readonly jobsSlot: {
    list?: (caller: SessionId) => unknown[]
    kill?: (id: string, caller: SessionId, reason?: string) => void
  }
  /**
   * The settings seam: `read` yields the remembered preferences when the
   * settings service has resolved them, `save` persists a patch of only the
   * keys that changed. Both optional — a composition without the service
   * boots with the flag/default alone.
   */
  readonly settings: {
    read?(): { skin?: string; breakpoints?: BreakpointRule[]; update?: { lastCheckAt: number; latest: string } } | undefined
    save?(patch: { skin?: string; breakpoints?: BreakpointRule[]; update?: { lastCheckAt: number; latest: string } }): void
    watch?(listener: (next: { skin?: string; breakpoints?: BreakpointRule[] }) => void): void
  }
  /**
   * The credentials seam: `sync` pushes the resolved key state into the app
   * (the service's describe is async, so this is push-shaped), and `save`
   * stores a new key. Both optional — a composition without the credentials
   * service shows nothing and stores nothing.
   */
  readonly credentials: {
    sync?(state: { configured: boolean; source?: string } | undefined): void
    save?(key: string): Promise<void>
  }
}

/**
 * Read the starting skin, by precedence: the `--skin` flag, then the choice
 * remembered in settings, then the shipped default. An explicit flag outranks
 * the memory — a one-off look must not rewrite a preference the user did not
 * change — and an unknown id anywhere falls back to the catalogue's first
 * entry rather than failing the boot.
 * @param config - The plugin configuration (flag-derived skin, when present).
 * @param saved - The remembered skin id from the settings service, if any.
 * @returns The skin.
 */
export function resolveSkin(config: Config, saved?: string): Skin {
  return findSkin(config.skin ?? saved ?? DEFAULT_SKIN_ID) ?? SKINS[0] ?? (() => {
    /* c8 ignore next -- the catalogue is never empty. */
    throw new Error('tvision: no skins loaded')
  })()
}

/**
 * Build the host that connects the application to one agent.
 *
 * The host is a plain object rather than a class because it is a set of
 * closures over the agent and the context, and nothing ever needs to inspect it.
 * @param input - Context, agent, config, and terminal.
 * @returns The host and a disposer for the work it started.
 */
export function createHost(input: MountInput): { host: AppHost; dispose(): void } {
  const { ctx, agent, config, terminal } = input
  const controllers = new Set<AbortController>()
  const project = new ProjectIndex(agent.session.header.cwd ?? process.cwd())
  let app: TvisionApp | undefined
  let quitting = false
  /**
   * The route's advertised context window, memoised. Reading it meant scanning
   * the whole event log backwards — on every painted frame, because the status
   * line asks per frame. Only a new `request/context` event can change the
   * answer, so that is the only invalidation.
   */
  let cachedContextWindow: number | undefined
  // The jobs registry rides in on the input; see MountInput.jobsSlot.
  const jobsSlot = input.jobsSlot

  const host: AppHost = {
    send(text: string, attachments?: readonly PendingAttachment[]): void {
      // A prompt sent while the agent is working steers the current step;
      // otherwise it opens a turn. That is what a terminal user expects from
      // Enter, and it is the same rule the web surface uses. Attached files
      // ride as durable file parts after the text — the adapter resolves each
      // to its model-visible handle, so the model sees the file, not a path
      // it has to be trusted to open.
      const content: [TextBlock, ...FileBlock[]] = [{ type: 'text', text }]
      for (const file of attachments ?? []) {
        content.push({
          type: 'file',
          attachment: {
            // The brand is dsh-attachment's; `attach()` stored the ref's own
            // id verbatim, so restoring it here is a round trip, not a guess.
            attachmentId: file.id as FileAttachmentRef['attachmentId'],
            name: file.name,
            bytes: file.bytes,
          },
        })
      }
      const message = createUserMessage({
        content,
        source: { kind: 'user' },
      })
      try {
        if (agent.status === 'running') agent.steer(message)
        else agent.followup(message)
      } catch (error) {
        app?.document.addNotice('error', `Could not send: ${describe(error)}`, Date.now())
      }
    },
    async attach(paths: readonly string[]): Promise<readonly AttachOutcome[]> {
      // The store is dsh-attachment-local's, composed by dsh-base; asking per
      // call (rather than injecting) is deliberate — `/attach` is rare, and a
      // composition without the store deserves the honest per-file error.
      // `saveFile` is the byte-level entry: the bytes came from our own disk,
      // so the base64 upload validation of `admitEncodedFile` would buy three
      // extra conversions and prove nothing.
      const store = ctx.get('attachments') as unknown as {
        saveFile: (input: { data: Uint8Array; name?: string }) => Promise<FileAttachmentRef>
      } | undefined
      if (store === undefined) {
        return paths.map(path => ({ ok: false as const, path, error: 'no attachment store in this composition' }))
      }
      const root = agent.session.header.cwd ?? process.cwd()
      return Promise.all(paths.map(async (path): Promise<AttachOutcome> => {
        try {
          const ref = await store.saveFile({ data: await readFile(resolve(root, path)), name: basename(path) })
          return { ok: true, path, id: ref.attachmentId, name: ref.name, bytes: ref.bytes }
        } catch (error) {
          return { ok: false, path, error: describe(error) }
        }
      }))
    },
    async applyUpdate(): Promise<never> {
      // Two install shapes exist today and the package knows which it is: a
      // git checkout linked by path (a .git beside package.json — Node
      // resolves the link, so the module URL is the checkout itself) updates
      // in place; a registry install defers to the launcher's pnpm plumbing.
      const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
      const gitCheckout = existsSync(join(packageRoot, '.git'))
      const profile = launchedProfileName()
      const command = gitCheckout
        ? { file: '/bin/sh', args: ['-c', 'git pull --ff-only && npm install && npm run build'], cwd: packageRoot }
        : { file: 'dsh', args: ['plugin', '--profile', profile ?? 'tvision', 'up', 'dsh-tvision'], cwd: undefined }
      // Release the terminal first, exactly as the resume handoff does: the
      // child writes progress where the desktop's alternate screen was.
      await ctx.root.fiber.dispose()
      const code = await new Promise<number | null>(resolveExit => {
        const child = spawn(command.file, command.args, { stdio: 'inherit', cwd: command.cwd, env: process.env })
        child.on('error', error => { process.stderr.write(`tvision: ${String(error)}\n`); resolveExit(1) })
        child.on('exit', status => resolveExit(status))
      })
      if (code !== 0) {
        process.stdout.write(`\ntvision: the update command exited with ${code}; restarting the current version.\n`)
        await waitForEnter()
      }
      // Either way the desktop restarts into this session — on the new
      // version after a successful update, on the old one after a failure.
      return restartIntoSession(ctx, String(agent.session.header.id))
    },
    async completeSessions(prefix: string): Promise<readonly SessionCandidate[]> {
      // The resolver is composed by our own bundle patch (dsh-base does not
      // mount it); a composition without it keeps the file-only completion.
      // Called as a method — detaching it would read services off undefined.
      const resolver = ctx.get('sessionReferenceResolver') as unknown as {
        listCandidates?: (agent: unknown, query?: string, limit?: number) => Promise<{
          sessionId: SessionId
          label: string
          cwd?: string
          sameWorkspace: boolean
        }[]>
      } | undefined
      const candidates = await resolver?.listCandidates?.(agent, prefix, 8) ?? []
      return candidates.map(candidate => ({
        mention: formatSessionReferenceMention({ sessionId: candidate.sessionId, label: candidate.label }),
        label: candidate.label,
        detail: `session · ${candidate.sameWorkspace ? 'this workspace' : candidate.cwd ?? 'elsewhere'}`,
      }))
    },
    /**
     * The catalog the `/model` picker lists: every route the composition
     * registered, in the runtime's own order.
     *
     * The llm and agent-default-model services are read on demand rather than
     * injected, the way `listSkills` reads the skill registry: a composition
     * without either still mounts the desktop, and `/model` simply stays the
     * harness's own read-only command there.
     */
    async listModels(): Promise<readonly ModelChoice[] | undefined> {
      const llm = ctx.get('llm') as unknown as {
        listProviders?: () => Promise<readonly { id: string }[]>
        listModels?: (provider: string) => Promise<readonly { id: string; name: string; inputModalities?: readonly string[] }[]>
      } | undefined
      if (llm?.listModels === undefined) return undefined
      // "Current" is what the agent is *running* (`agent.options`), not the
      // configured default: the two diverge for the rest of a session after a
      // save, and the status bar reads the former — so the picker must too, or
      // the two surfaces disagree about which route is live.
      const running = agent.options as { provider?: string; model?: string } | undefined
      const current = running?.provider !== undefined && running.model !== undefined
        ? { provider: running.provider, model: running.model }
        : undefined
      const providerIds = llm.listProviders === undefined
        ? (current?.provider === undefined ? [] : [current.provider])
        : (await llm.listProviders()).map(provider => provider.id)
      const providers = providerIds
      const choices: ModelChoice[] = []
      for (const provider of providers) {
        let models: readonly { id: string; name: string; inputModalities?: readonly string[] }[]
        try {
          models = await llm.listModels(provider)
        } catch {
          // A route whose adapter is not registered lists nothing; the catalog
          // is what runs, not what the settings mention.
          continue
        }
        for (const model of models) {
          choices.push({
            provider,
            id: model.id,
            name: model.name === '' ? model.id : model.name,
            current: provider === current?.provider && model.id === current.model,
            ...(model.inputModalities === undefined ? {} : { modalities: model.inputModalities }),
          })
        }
      }
      return choices
    },
    /**
     * Persist a selection as the profile's default model — the same save the
     * web Models page makes, so the choice outlives the session and the two
     * front ends agree.
     */
    async selectModel(choice: ModelChoice): Promise<{ ok: true } | { ok: false; error: string }> {
      const defaults = ctx.get('agentDefaultModel') as unknown as {
        saveSelection?: (next: { provider: string; model: string }) => Promise<void>
      } | undefined
      if (defaults?.saveSelection === undefined) {
        return { ok: false, error: 'this composition has no default-model service' }
      }
      try {
        await defaults.saveSelection({ provider: choice.provider, model: choice.id })
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
    async listSkills(): Promise<readonly SkillRow[]> {
      // The registry is dsh-skill's, composed by dsh-base; the view options
      // carry the session's cwd so filesystem providers discover workspace
      // skills, and only user-invocable entries reach the desktop.
      const skills = ctx.get('skills') as unknown as {
        list: (options: { cwd?: string }) => Promise<SkillSummary[]>
      } | undefined
      if (skills === undefined) return []
      const listed = await skills.list({ cwd: agent.session.header.cwd ?? process.cwd() })
      return listed.filter(isUserInvocable).map(skill => ({
        name: skill.name,
        description: skill.description,
        modelInvocable: skill.invocation.modelInvocable,
      }))
    },
    async invokeSkill(line: string): Promise<boolean> {
      // `/name extra text`: the skill body rides in the canonical wrapper and
      // the extra text stays outside it, which is the documented shape both
      // the model-facing tool and the host-side injection share.
      const name = line.slice(1).split(/\s+/u)[0] ?? ''
      if (name === '') return false
      const skills = ctx.get('skills') as unknown as {
        get: (name: string, options: { cwd?: string }) => Promise<SkillDefinition | undefined>
      } | undefined
      if (skills === undefined) return false
      const definition = await skills.get(name, { cwd: agent.session.header.cwd ?? process.cwd() })
      if (definition === undefined || !isUserInvocable(definition)) return false
      const extra = line.slice(1 + name.length).trim()
      const content: TextBlock[] = [{ type: 'text', text: renderSkillContent(definition) }]
      if (extra !== '') content.push({ type: 'text', text: extra })
      const message = createUserMessage({
        content,
        source: { kind: 'skill-invocation', name, form: 'instructions' },
      })
      try {
        if (agent.status === 'running') agent.steer(message)
        else agent.followup(message)
      } catch (error) {
        app?.document.addNotice('error', `Could not invoke ${name}: ${describe(error)}`, Date.now())
      }
      return true
    },
    async loadSubagent(id: string): Promise<boolean> {
      // The sessions service opens the child's durable log, and
      // snapshotEvents is the same primitive the resume backfill reads. An
      // absent service or unknown id resolves false — the honest empty
      // window, not a silent one.
      if (app === undefined) return false
      const sessions = ctx.get('sessions') as unknown as {
        get?: (id: string) => { snapshotEvents: () => readonly unknown[] } | undefined
      } | undefined
      const child = sessions?.get?.(id)
      if (child === undefined) return false
      const seeds = child.snapshotEvents()
      for (const event of seeds) {
        void app.applySubagentEvent(id, event as unknown as { type: string; seq: number; time: number; data?: unknown })
      }
      return seeds.length > 0
    },
    async runCommand(line: string) {
      const controller = new AbortController()
      controllers.add(controller)
      try {
        // Four arguments: the runtime reads `signal.aborted` immediately, so
        // passing the signal in the attachments slot throws before dispatch.
        const execution = await ctx.commands.execute(agent, line, [], controller.signal)
        if (execution === undefined) return undefined
        return execution.result.kind === 'error'
          ? { kind: 'error' as const, text: execution.result.text }
          : {
              kind: 'success' as const,
              ...(execution.result.text === undefined ? {} : { text: execution.result.text }),
            }
      } finally {
        controllers.delete(controller)
      }
    },
    cancel(): void {
      agent.cancel({ kind: 'user' })
    },
    commands: () => ctx.commands.list(agent).map(command => ({
      name: command.name,
      description: command.description,
    })),
    modelLabel: () => {
      const options = agent.options as { provider?: string; model?: string } | undefined
      if (options?.provider === undefined || options.model === undefined) return undefined
      return `${options.provider}/${options.model}`
    },
    contextWindow: () => {
      if (cachedContextWindow !== undefined) return cachedContextWindow
      // The route's advertised window rides `request/context`, which is absent
      // until the first request — which reads correctly as "not yet known" and
      // hides the pressure bar rather than showing a fabricated one.
      const events = agent.session.snapshotEvents()
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index]
        if (event?.type !== 'request/context') continue
        const contextWindow = (event.data as { contextWindow?: number }).contextWindow
        if (typeof contextWindow === 'number') {
          cachedContextWindow = contextWindow
          return contextWindow
        }
      }
      return 0
    },
    async resume(sessionId: string, cwd?: string): Promise<never> {
      const host = ctx.get('tvisionResumeHost')
      if (host === undefined) {
        throw new Error('this launcher cannot resume in place; restart with --resume')
      }
      // Never returns on success.
      return host.handoff(sessionId, cwd)
    },
    async indexFiles() {
      const snapshot = project.refresh()
      return {
        rows: project.rows(),
        paths: snapshot.files.map(file => file.path),
        summary: project.summary(),
      }
    },
    // The `@file` completion reads the same index the Project window shows, so
    // the two can never disagree about what exists. Without this the Tab
    // completion is silently dead in production — the demo supplies its own
    // list, which is why the gap did not show there.
    files: (prefix: string): readonly string[] => project.complete(prefix),
    killJob: (id: string): void => {
      if (jobsSlot.kill === undefined) {
        ctx.logger.warn(`tvision: no jobs registry; cannot kill ${id}`)
        return
      }
      jobsSlot.kill(id, agent.id)
    },
    saveSettings: (patch: { skin?: string; breakpoints?: BreakpointRule[] }): void => {
      input.settings.save?.(patch)
    },
    saveApiKey: (key: string): Promise<void> => {
      if (input.credentials.save === undefined) {
        return Promise.reject(new Error('this composition has no credentials service'))
      }
      return input.credentials.save(key)
    },
    quit(): void {
      if (quitting) return
      quitting = true
      input.requestExit()
    },
  }

  // The teardown path runs this disposer twice by design: requestExit calls it
  // directly so the goodbye lands before the tree unwinds, and disposing the
  // root fiber then runs the effect's own disposer. Without the guard the
  // goodbye printed twice — once per pass.
  let disposed = false
  return {
    host,
    dispose: () => {
      if (disposed) return
      disposed = true
      for (const controller of controllers) controller.abort()
      controllers.clear()
      if (config.goodbye !== undefined) terminal.write(`\n${config.goodbye}\n`)
      app = undefined
    },
    // `app` is assigned by `mount` through this setter, so the host's closures
    // can reach the desktop without a circular construction. `invalidateContext`
    // rides the same object: the mount owns the event subscription that knows
    // when a new `request/context` has arrived.
    ...({
      attach: (instance: TvisionApp) => { app = instance },
      invalidateContext: () => { cachedContextWindow = undefined },
      projectRoot: project.indexedRoot,
    } as object),
  }
}

/**
 * Describe any thrown value as a one-line message.
 * @param error - Whatever was thrown.
 * @returns A readable string.
 */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Send a line captured from the process streams to DSH's logger.
 *
 * The logger has no console exporter in a product profile, so the line stays
 * out of the terminal without being discarded: it remains in the diagnostic
 * buffer. The format string is `%s` rather than the line itself because the
 * logger applies printf substitutions, and a captured line containing `%s`
 * would otherwise consume the next argument.
 * @param ctx - Plugin context, for the logger.
 * @returns The sink a screen-output guard calls.
 */
function screenOutputSink(ctx: Context): StrayOutputSink {
  return (level, line) => {
    if (level === 'error') ctx.logger.error('%s', line)
    else if (level === 'warn') ctx.logger.warn('%s', line)
    else ctx.logger.info('%s', line)
  }
}

/**
 * The resume boot's splash screen, painted before the agent exists.
 *
 * The desktop mounts when the harness raises `agent/created`; a resumed agent
 * appears only after the store opens the log, which for a busy lock or a very
 * large session can take a long while — and until then nothing else draws.
 * The splash owns the screen first: a status line that updates, an existence
 * check that fails fast on an unknown id instead of waiting forever, and
 * Ctrl+C restored to its terminal meaning for the duration.
 * @param ctx - Plugin context, for the sessions service and exit.
 * @param sessionId - The id being resumed.
 * @returns A handle whose `dismiss` hands the screen to the desktop.
 */
function installResumeSplash(ctx: Context, sessionId: string): { dismiss(): void } {
  const out = process.stdout
  const started = Date.now()
  // The harness is still starting the session, and a plugin may log a model
  // listing during that wait; the alternate screen is already the splash, so
  // those lines belong in the logger, not across the status text.
  const screen = captureStrayOutput(screenOutputSink(ctx))
  out.write('\u001B[?1049h\u001B[?25l\u001B[2J\u001B[H')
  const short = sessionId.length > 24 ? `${sessionId.slice(0, 21)}…` : sessionId
  const paint = (status: string): void => {
    const elapsed = Math.round((Date.now() - started) / 1000)
    out.write(`\u001B[Htvision — resuming ${short}\r\n\r\n  ${status} (${elapsed}s)\r\n\r\n  Ctrl+C gives up and restores the terminal.\u001B[K`)
  }
  paint('asking the harness for the session')
  let dismissed = false
  const timer = setInterval(() => {
    if (dismissed) return
    paint('the harness is still loading the session — a busy lock or a very large log takes a while')
  }, 5000)
  const onInterrupt = (): void => {
    out.write('\u001B[?25h\u001B[?1049l')
    screen.restore()
    process.exit(130)
  }
  process.on('SIGINT', onInterrupt)
  // Fail fast on an id the store has never heard of: waiting for an agent
  // that will never be created is the silent hang this splash exists to end.
  setTimeout(() => {
    if (dismissed) return
    try {
      const sessions = ctx.get('sessions') as unknown as {
        get?: (id: string) => unknown
      } | undefined
      if (sessions?.get?.(sessionId) === undefined) {
        dismissed = true
        clearInterval(timer)
        process.off('SIGINT', onInterrupt)
        out.write(`\u001B[?25h\u001B[?1049l`)
        // Restore before the error line: the shell is the screen again, and
        // this diagnostic is the one the user needs to read.
        screen.restore()
        process.stderr.write(`tvision: no session "${sessionId}" in this DSH home — check the id the goodbye printed.\n`)
        ctx.appExit?.(1)
      }
    } catch {
      /* The service not being up yet is ordinary; the watchdog keeps waiting. */
    }
  }, 3000)
  return {
    dismiss(): void {
      if (dismissed) return
      dismissed = true
      clearInterval(timer)
      process.off('SIGINT', onInterrupt)
      screen.restore()
    },
  }
}

/**
 * Mount the desktop against one agent and start reading the terminal.
 * @param input - Context, agent, config, and terminal.
 * @returns A disposer that releases the terminal.
 */
export function mount(input: MountInput): () => void {
  const { ctx, agent, config, terminal } = input
  if (input.jobsSlot === undefined) throw new Error('tvision: mount needs a jobsSlot')
  const handle = createHost(input)
  const attach = (handle as unknown as { attach?: (app: TvisionApp) => void }).attach
  const size = terminal.size()
  const app = new TvisionApp({
    terminal: {
      get columns(): number { return terminal.columns },
      get rows(): number { return terminal.rows },
      write: (data: string) => terminal.write(data),
    },
    host: handle.host,
    info: {
      name: 'tvision',
      version: VERSION,
      sessionId: String(agent.id),
      cwd: agent.session.header.cwd ?? process.cwd(),
    },
    skin: resolveSkin(config, input.settings.read?.()?.skin),
  })
  // Stored breakpoints are the starting rules. Applied without writing back:
  // a load that saved would rewrite the file on every boot for nothing.
  const storedBreakpoints = input.settings.read?.()?.breakpoints
  if (storedBreakpoints !== undefined) app.setBreakpoints(storedBreakpoints, { persist: false })
  attach?.(app)
  // Credential state flows one way: the seam pushes, the app displays. The
  // seam may have read the service before this effect ran, so attach the sink
  // and replay whatever it already knows.
  const credentialSeam = input.credentials as MountInput['credentials'] & {
    last?: { configured: boolean; source?: string }
    push?: (state: { configured: boolean; source?: string } | undefined) => void
  }
  credentialSeam.push = (state) => { app.setCredentialState(state) }
  if (credentialSeam.last !== undefined) app.setCredentialState(credentialSeam.last)
  input.credentials.sync = credentialSeam.sync

  // The settings user layer resolves after this effect runs on a cold boot, so
  // the remembered skin can arrive one frame late; watch keeps it honest — and
  // covers a rule edited in another window of the same file.
  input.settings.watch?.((next) => {
    if (config.skin === undefined && next.skin !== undefined) {
      app.setSkin(skinOrDefault(next.skin))
    }
    if (next.breakpoints !== undefined) app.setBreakpoints(next.breakpoints, { persist: false })
  })

  // 1. The conversation: one subscription, folded into the document. A tool that
  //    touched the filesystem also invalidates the project index, which is why
  //    the fold reports that rather than the view guessing at it.
  const invalidateContext = (handle as unknown as { invalidateContext?: () => void }).invalidateContext
  let readMeter: ((session: unknown) => void) | undefined
  // Events fold one at a time in arrival order, whether they arrived live or
  // from the resume backfill below — one shared chain is what keeps a
  // replay's screen identical to the live turn's.
  let foldChain: Promise<void> = Promise.resolve()
  const foldOne = (event: unknown): Promise<void> => {
    foldChain = foldChain
      .then(() => app.applyEvent(event as { type: string; seq: number; time: number; data?: unknown }))
      .catch(error => { ctx.logger.warn(`tvision: the fold rejected an event: ${String(error)}`) })
    return foldChain
  }
  const offSession = ctx.on('session/event', (session, event) => {
    if (session !== agent.session) {
      // A child session — one the main agent delegated to — rides the same
      // firehose. Its transcript belongs in its own document, rendered when
      // the user opens it from the Subagents window; discarding it here is
      // what made subagents invisible.
      const id = String((session as { id?: unknown }).id ?? '')
      if (id !== '') void app.applySubagentEvent(id, event as unknown as { type: string; seq: number; time: number; data?: unknown })
      return
    }
    // A new advertised context window rides this event and nothing else; the
    // host's memoised value dies with it. The cast mirrors the event's own shape.
    if ((event as { type?: string }).type === 'request/context') invalidateContext?.()
    readMeter?.(session)
    void foldOne(event)
      .then(() => {
        if (isFileMutatingTool(event)) void refreshProject()
      })
  })
  // 1b. Resumed history never rides the firehose: the session seeds its log
  //     at construction and constructor seeds do not emit `session/event`,
  //     so without this the desktop boots into an empty transcript while the
  //     model quietly carries the whole context. The seeds fold through the
  //     same path live events take, which is also the fold's contract — a
  //     replay must produce the screen the live turn did. (For a fresh
  //     session there are no seeds and this loop is a no-op.)
  for (const seed of agent.session.snapshotEvents()) void foldOne(seed)

  // 2. Agent lifecycle keeps the running indicator honest when a turn is
  //    cancelled without a closing event.
  const offStatus = ctx.on('agent/status', () => {
    app.windows.requestRender()
  })

  // 2b. Subagent lifecycle flips the catalog's running markers. Scope-filtered
  //     dispatch keys the carrier by the delegating parent, and the typed
  //     listener sees only the `info` argument.
  const offSubStart = ctx.on('subagent/start', info => {
    if (typeof info?.id === 'string') app.setSubagentRunning(info.id, true)
  })
  const offSubEnd = ctx.on('subagent/end', info => {
    if (typeof info?.id === 'string') app.setSubagentRunning(info.id, false)
  })

  // 3. Approvals: claim the waterfall for our own agent, delegate otherwise.
  //    Returning an outcome is what makes gated tools work at all; with no
  //    answerer the harness fails closed and denies every one of them.
  const offApproval = ctx.on('approval/request', async (request, next) => {
    if (request.agent !== agent) return next()
    return app.askApproval({
      toolName: request.toolName,
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    })
  })

  // 4. Structured questions, including plan review, which arrives as one.
  const offQuestions = ctx.on('user-questions/request', async (request, next) => {
    const answer = await app.askQuestions(request)
    return answer ?? next()
  })

  // 5. Breakpoints: hold matching tool calls before they run. Returning
  //    `next()` on every pass-through and every grant is the point — the call
  //    clears *this* gate, and every later one (the approval waterfall
  //    included) still gets its turn. Only a refusal short-circuits, which is
  //    what fail-closed means at this seam. The registry re-checks
  //    cancellation once the dialog settles, so an aborted turn surfaces as
  //    an abort rather than a denial.
  const offBreakpoints = ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent !== agent) return next()
    const decision = await app.checkBreakpoint({
      name: exec.name,
      arguments: exec.arguments,
      ...(exec.signal === undefined ? {} : { signal: exec.signal }),
    })
    if (decision === 'deny') return { kind: 'deny', reason: 'stopped by a tvision breakpoint' }
    return next()
  })

  // 5. The window contents the host owns. The Sessions and Project windows are
  //    not on screen at boot, and filling them is the expensive half of mount:
  //    listing sessions scans the whole store and reads up to SESSION_TITLE_LIMIT
  //    logs for titles, the index walks the tree. So the first fill waits until
  //    the desktop has drawn; later refreshes ride the events that change them,
  //    never the frame loop.
  const offCreated = ctx.on('agent/created', () => {
    void refreshSessions()
    return undefined
  })

  // 7. The workspace watcher: external edits land in the Project window too.
  //    It rides the same coalescing refresh the tool trigger uses, so a burst
  //    of editor saves costs one walk, and its own debounce absorbs the
  //    write-settle churn chokidar reports per file. A home-directory root is
  //    never watched: `fs.watch(recursive)` has no exclusion list, so on a
  //    board launched from `~` it walked 40k+ directories for a tree that is
  //    not a project (the index still refreshes after every file-mutating tool).
  const projectRoot = (handle as unknown as { projectRoot?: string }).projectRoot ?? process.cwd()
  let stopStartedWatcher: (() => void) | undefined
  const warmup = setTimeout(() => {
    void refreshProject()
    void refreshSessions()
    if (isHomeDirectory(projectRoot)) {
      ctx.logger.info('tvision: workspace watcher off — the project root is the home directory')
      return
    }
    stopStartedWatcher = createProjectWatcher(
      projectRoot,
      () => { void refreshProject() },
      error => { ctx.logger.warn(`tvision: workspace watcher failed: ${String(error)}`) },
    )
  }, POST_BOOT_WARMUP_MS)
  const stopWatcher = (): void => {
    clearTimeout(warmup)
    stopStartedWatcher?.()
  }

  // 6. Background jobs: a service subscription, not session events — a job
  //    outlives the turn that started it. The callback only runs when a
  //    registry exists, so a composition without one keeps the empty window.
  void ctx.inject(['jobs'], () => {
    // dsh-jobs 0.2.0 fences access by the owner's id (typed `SessionId` in
    // the API, but the producers register with the owning *agent's* id —
    // dsh-tool-bash starts jobs with `owner: exec.agent.id`), so every
    // registry call and the event filter take the main agent's id.
    const registry = ctx.get('jobs') as unknown as {
      list: (caller?: SessionId) => unknown[]
      kill: (id: string, caller?: SessionId, reason?: string) => void
      events: {
        subscribe: (
          filter: { owner: SessionId },
          listener: (event: { type: string }) => void,
        ) => () => void
      }
    }
    const caller = agent.id
    input.jobsSlot.list = (listCaller) => registry.list(listCaller)
    input.jobsSlot.kill = (id, killCaller, reason?) => { registry.kill(id, killCaller, reason) }
    const sync = (): void => {
      app.setJobs(registry.list(caller) as readonly import('./app/jobs.ts').JobSummary[])
    }
    sync()
    // The 0.2.0 event stream delivers per commit, not per visible-set change.
    // Re-list on the lifecycle commits the roster renders — registered,
    // stopping, settled, removed — and skip `output` (fires per appended
    // chunk) and `progress` (the roster shows no progress line), or every
    // chunk of output would pay a full re-read.
    return registry.events.subscribe({ owner: caller }, event => {
      if (event.type !== 'output' && event.type !== 'progress') sync()
    })
  })

  // The token meter is a dsh-base projection, not a service we own: when the
  // composition registers session projections, the registry folds the same
  // event before our handler runs (it subscribed first, in dsh-base), so one
  // snapshot read per session event is current by construction and carries
  // the authoritative usage split — uncached input, output, both cache
  // columns — plus the provider-reported context pressure. Without the
  // registry the status bar keeps its event-derived numbers.
  void ctx.inject(['sessionProjections'], () => {
    const projections = ctx.get('sessionProjections') as unknown as {
      snapshot: (session: unknown, keys?: readonly string[]) => { values: Record<string, unknown> }
    }
    readMeter = (session) => {
      try {
        // Only the two units we read: an unselected snapshot computes and
        // schema-validates every registered unit's wire view, and this runs
        // per session event — chunks included.
        const { values } = projections.snapshot(session, ['tokenUsage', 'contextPressure'])
        const usage = values['tokenUsage'] as TokenUsageProjection | undefined
        const context = values['contextPressure'] as ContextPressureProjection | undefined
        if (usage === undefined && context === undefined) return
        app.setMeter({
          input: usage?.uncachedInputTokens ?? 0,
          output: usage?.outputTokens ?? 0,
          cacheRead: usage?.cacheReadTokens ?? 0,
          cacheWrite: usage?.cacheWriteTokens ?? 0,
          ...(context?.pressureTokens === undefined ? {} : { pressure: context.pressureTokens }),
          ...(context?.contextWindow === undefined ? {} : { contextWindow: context.contextWindow }),
        })
      } catch (error) {
        ctx.logger.warn(`tvision: token-meter snapshot failed: ${String(error)}`)
      }
    }
    // An initial read covers a resumed session: the meter's numbers live in
    // the projection, not in our fold, so no live event will deliver them
    // until the next turn starts.
    readMeter(agent.session)
  })

  // The skill catalog rides the same seam: listed once at mount so `/`
  // completion knows the names, and again whenever the Skills window opens.
  const refreshSkills = (): void => {
    void handle.host.listSkills?.()
      .then(rows => app.setSkills(rows))
      .catch(error => { ctx.logger.warn(`tvision: skill listing failed: ${String(error)}`) })
  }
  refreshSkills()

  // Newer-release awareness: one GitHub query per day at most, silent on
  // every failure (a flaky route to api.github.com must never delay or noise
  // the desktop), and the answer persists so the next boot skips the ask.
  if (config.updateCheck !== false) {
    const state = input.settings.read?.()?.update
    if (state === undefined || Date.now() - state.lastCheckAt > 24 * 60 * 60 * 1000) {
      void fetch('https://api.github.com/repos/hongxin/dsh-tvision/releases/latest', {
        headers: { 'user-agent': `dsh-tvision/${VERSION}`, accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(3000),
      })
        .then(response => response.json() as Promise<{ tag_name?: string }>)
        .then(release => {
          const tag = typeof release.tag_name === 'string' ? release.tag_name.replace(/^v/u, '') : ''
          if (tag === '') throw new Error('no tag_name in the release payload')
          input.settings.save?.({ update: { lastCheckAt: Date.now(), latest: tag } })
          if (semverNewer(tag, VERSION)) {
            app.setUpdateAvailable({ current: VERSION, latest: tag, firstSeen: state?.latest !== tag })
          }
        })
        .catch(() => {
          // Offline, rate-limited, or a payload we do not recognise: quiet.
        })
    } else if (state.latest !== undefined && semverNewer(state.latest, VERSION)) {
      // A cached finding keeps its cell without re-asking the network.
      app.setUpdateAvailable({ current: VERSION, latest: state.latest, firstSeen: false })
    }
  }

  // Session candidates for the @-completion: prefetched once so the first
  // popup paints from cache; the completion's opening keystroke refreshes.
  void handle.host.completeSessions?.('')
    .then(candidates => app.setSessionCandidates(candidates))
    .catch(error => { ctx.logger.warn(`tvision: session candidates failed: ${String(error).slice(0, 200)}`) })

  let projectTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * Re-index the workspace. Coalesced: a turn can run a dozen shell commands and
   * each one would otherwise trigger a full walk.
   * @returns A promise that settles when the re-index has been scheduled.
   */
  async function refreshProject(): Promise<void> {
    if (projectTimer !== undefined) clearTimeout(projectTimer)
    projectTimer = setTimeout(() => {
      projectTimer = undefined
      void app.refreshProject()
    }, PROJECT_REINDEX_DEBOUNCE_MS)
  }

  /**
   * Load the resumable sessions into the Sessions window.
   * @returns A promise that settles when the list has been applied.
   */
  async function refreshSessions(): Promise<void> {
    const query = ctx.get('sessionQuery')
    if (query === undefined) return
    try {
      const records = await query.listSessions()
      // Titles cost a log read each, so only the visible page is asked for.
      const page = records.slice(0, SESSION_TITLE_LIMIT)
      const titles = new Map<string, string>()
      if (page.length > 0) {
        const snapshots = await query.readTitleSnapshots(page.map(record => record.header.id))
        for (const observation of snapshots) {
          // A rejected observation is isolated to its session: leave that row
          // untitled and keep the rest of the list.
          if (observation.status !== 'fulfilled') continue
          const title = observation.value.title?.title
          if (typeof title === 'string' && title !== '') {
            titles.set(String(observation.sessionId), title)
          }
        }
      }
      app.setSessions(records.map(record => ({
        id: String(record.header.id),
        createdAt: record.header.createdAt,
        ...(record.header.cwd === undefined ? {} : { cwd: record.header.cwd }),
        live: record.live,
        persisted: record.persisted,
        ...(titles.get(String(record.header.id)) === undefined
          ? {}
          : { title: titles.get(String(record.header.id)) }),
      })), homeDirectory())
    } catch (error) {
      // A query failure must not take the desktop down; the window simply says so.
      app.setWindowTitle(WINDOW_IDS.sessions, 'Sessions — unavailable')
      ctx.logger.warn(`tvision: could not list sessions: ${String(error)}`)
    }
  }

  const escapeFlush = (): void => app.flushInput()
  terminal.onEscapeTimeout = escapeFlush
  terminal.setTitle(`tvision — ${String(agent.id)}`)
  // The alternate screen is now the app's, and any library that writes to
  // stderr from here on would land in the middle of the grid. The guard hands
  // those lines to the logger until `app.stop()` gives the screen back.
  const screen = captureStrayOutput(screenOutputSink(ctx))
  let stopFrameLoop: (() => void) | undefined
  try {
    app.start()
    // 6. The repaint pump. Everything above only *marks* frames due; without this
    //    loop the desktop paints once at mount and never again, no matter what the
    //    agent streams or the user types. The demo has its own; this is the one
    //    the real profile runs on.
    stopFrameLoop = app.startFrameLoop()
    // 5. Terminal input: raw mode in, decoded events out. The terminal owns the
    //    ESC timeout, because only it knows when input went quiet.
    terminal.start(
      chunk => app.feed(chunk),
      () => app.handle({ type: 'resize', columns: terminal.columns, rows: terminal.rows }),
    )
  } catch (error) {
    stopFrameLoop?.()
    screen.restore()
    throw error
  }

  return () => {
    // Stop the watcher first: an event landing after teardown would schedule
    // a refresh onto an app that no longer owns a terminal.
    stopWatcher()
    // Stop the pump first: a tick that lands after the alternate screen is
    // left paints a frame onto the shell the user just got back.
    stopFrameLoop?.()
    offSession()
    offStatus()
    offSubStart()
    offSubEnd()
    offCreated()
    if (projectTimer !== undefined) clearTimeout(projectTimer)
    offApproval()
    offQuestions()
    offBreakpoints()
    terminal.onEscapeTimeout = undefined
    try {
      app.stop()
    } finally {
      // The alternate screen is gone; stderr belongs to the shell again.
      // Restore before `handle.dispose`, whose goodbye and failure messages
      // must be readable on the terminal the user just got back.
      screen.restore()
    }
    terminal.stop()
    handle.dispose()
    void size
  }
}

/**
 * Cordis plugin entry point.
 *
 * Nothing mounts until the agent it drives exists, because a front end has no
 * meaning without one. The mount is owned by an effect, so disposing the plugin
 * releases the terminal — which matters more here than anywhere else, because
 * the resource being leaked is the user's shell.
 * @param ctx - Plugin context.
 * @param config - Plugin configuration from the profile patch.
 */
/**
 * The remembered-skin seam, filled when (and only when) a settings provider
 * exists. Registered under the plugin's own namespace in $DSH_HOME/settings.yaml
 * — the same file the web surface's preferences live in.
 */
function createSettingsSeam(ctx: Context): MountInput['settings'] {
  const seam: MountInput['settings'] = {}
  void ctx.inject(['settings'], () => {
    const service = ctx.get('settings') as unknown as {
      register: (ns: string, schema: unknown) => {
        get: () => { skin?: string; breakpoints?: BreakpointRule[] }
        watch: (listener: (next: { skin?: string; breakpoints?: BreakpointRule[] }) => void) => () => void
        update: (patch: { skin?: string; breakpoints?: BreakpointRule[] }) => Promise<void>
      }
    }
    const scope = service.register('tvision', TVISION_SETTINGS)
    seam.read = () => scope.get()
    seam.save = (patch) => { void scope.update(patch) }
    seam.watch = (listener) => scope.watch(listener)
  })
  return seam
}

/**
 * The credentials seam, filled when a credentials provider exists. The key's
 * resolved state (configured, source) is pushed into the app — describe is
 * async, so no pull-shaped seam could answer per frame — and saves go through
 * the provider's set, which persists to $DSH_HOME/.credentials.yaml.
 */
function createCredentialsSeam(ctx: Context): MountInput['credentials'] {
  // The seam caches the latest state: the service may resolve (and describe)
  // before mount attaches its sink, and that first read is exactly the one
  // that decides whether the desktop opens with a warning.
  const seam: MountInput['credentials'] & {
    last?: { configured: boolean; source?: string }
    push?: (state: { configured: boolean; source?: string } | undefined) => void
  } = {}
  const ref = credentialRef('DEEPSEEK_API_KEY')
  void ctx.inject(['credentials'], () => {
    const service = ctx.get('credentials') as unknown as {
      describe: (ref: unknown) => Promise<{ configured: boolean; source?: string; writable: boolean }>
      set: (ref: unknown, value: string) => Promise<void>
    }
    seam.sync = (state) => {
      seam.last = state
      seam.push?.(state)
    }
    seam.save = (key) => service.set(ref, key)
    const sync = (): void => {
      void service.describe(ref)
        .then(info => seam.sync?.({ configured: info.configured, source: info.source }))
        .catch(error => ctx.logger.warn(`tvision: could not read credential state: ${String(error)}`))
    }
    // Both the initial read and every change — the provider watches its file
    // and hot-publishes external edits — land in the same place.
    sync()
    ctx.on('credentials/reference-updated', sync)
  })
  return seam
}

export function apply(ctx: Context, config: Config = {}): void {
  // A resume boot used to show nothing until the harness produced the agent —
  // and for a locked store or a very large log that could be tens of seconds
  // or forever, which reads as a hung terminal. The splash paints first: the
  // reader sees life, an honest status, and a way out.
  const startup = ctx.tvisionStartup
  const splash = startup?.resume === true
    ? installResumeSplash(ctx, String(startup.sessionId))
    : undefined
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    // Not a terminal: nothing here can work, and frame-drawing into a pipe is
    // worse than saying so.
    ctx.logger.info('tvision: stdin/stdout is not a TTY; the desktop will not mount')
    return
  }
  const wanted = (config.sessionId ?? 'main') as SessionId
  const mountFor = (agent: Agent): void => {
    ctx.effect(() => {
      splash?.dismiss()
      const terminal = new ProcessTerminal({ mouse: config.mouse ?? true })
      const disposer = mount({
        ctx,
        agent,
        config,
        terminal,
        jobsSlot: {},
        settings: createSettingsSeam(ctx),
        credentials: createCredentialsSeam(ctx),
        requestExit: () => {
          // Leave the alternate screen first, then let the tree unwind: a
          // process that exits from inside raw mode leaves the shell broken.
          disposer()
          void ctx.root.fiber.dispose()
          ctx.appExit?.(0)
        },
      })
      return disposer
    })
  }
  // dsh 0.2.2: the registry's live-agent set is `get`/`list` by name or id —
  // `roots()` went when agents became a named tree.
  const existing = ctx.agents.get(wanted)
  if (existing !== undefined) {
    mountFor(existing)
    return
  }
  const off = ctx.on('agent/created', (payload) => {
    if (payload.agent.id !== wanted) return undefined
    off()
    mountFor(payload.agent)
    return undefined
  })
  ctx.effect(() => off)
}
