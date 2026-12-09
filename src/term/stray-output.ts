/**
 * Keep libraries from painting their diagnostics onto the desktop.
 *
 * A full-screen application owns the terminal while its alternate screen is
 * active, but a plugin loaded underneath it has no way to know that. The
 * DeepSeek provider, for instance, reports every successful model listing with
 * `console.error` because product profiles mount no console exporter for
 * `ctx.logger`; on a pty that line lands in the middle of the frame and,
 * because the renderer only repaints changed cells, can stay there until the
 * next full repaint.
 *
 * This module does not try to identify offenders. It takes the process streams
 * away for the duration of the screen ownership, splits what was written into
 * lines, and hands those lines to the host. The host routes them to the DSH
 * logger, which is where a diagnostic belongs — not the cell grid.
 *
 * Two properties are deliberate:
 *
 * - **Only the JS-level sinks are patched.** A subprocess that inherits fd 2
 *   writes to the pty directly and is untouched; capturing that would require
 *   reopening the file descriptor and would also change what a child sees.
 * - **The sink cannot write back into the guard.** A logger exporter that
 *   writes to `console.error` would otherwise recurse through the same line
 *   forever; while one line is being delivered, further writes are dropped.
 * @module dsh-tvision/term/stray-output
 */

import { format } from 'node:util'

/** Severity of a line written while the desktop owned the screen. */
export type StrayOutputLevel = 'log' | 'info' | 'warn' | 'error' | 'debug'

/**
 * Receive one line that would otherwise have reached the terminal.
 * @param level - The console method it came from, or `log` for raw stderr.
 * @param line - One line, without its newline.
 */
export type StrayOutputSink = (level: StrayOutputLevel, line: string) => void

/** The process-level sinks a guard replaces. Injectable so tests need no globals. */
export interface StrayOutputTargets {
  /** Console methods that write to stdout or stderr. */
  readonly console: Pick<Console, 'log' | 'info' | 'warn' | 'error' | 'debug'>
  /** The stderr stream, which parts of the harness write to directly. */
  readonly stderr: {
    write: (
      chunk: string | Uint8Array,
      encoding?: BufferEncoding | ((error?: Error | null) => void),
      callback?: (error?: Error | null) => void,
    ) => boolean
  }
}

/** A live capture; {@link StrayOutputGuard.restore} gives the streams back. */
export interface StrayOutputGuard {
  /**
   * Flush a partial final line and restore the original sinks. Idempotent: the
   * terminal may be released from a normal exit and from a tree unwind.
   */
  restore(): void
}

/** Longest line kept for the sink; a runaway write must not hold unbounded text. */
const MAX_LINE_LENGTH = 4096

/**
 * Take the process's console and stderr until {@link StrayOutputGuard.restore}.
 *
 * The guard is meant to bracket the alternate screen rather than the whole
 * process: before the desktop mounts, a diagnostic belongs on the shell, and
 * after it leaves, the shell is the right place again.
 * @param sink - Where captured lines go; see {@link StrayOutputSink}.
 * @param targets - The sinks to replace (defaults to the process globals).
 * @returns The guard.
 */
export function captureStrayOutput(
  sink: StrayOutputSink,
  targets: StrayOutputTargets = {
    console,
    // Node's `write` is overloaded, but the implementation accepts the union of
    // both forms at runtime; this narrows it to the one shape the guard reads.
    stderr: process.stderr as unknown as StrayOutputTargets['stderr'],
  },
): StrayOutputGuard {
  const original = {
    log: targets.console.log,
    info: targets.console.info,
    warn: targets.console.warn,
    error: targets.console.error,
    debug: targets.console.debug,
    stderrWrite: targets.stderr.write,
  }
  let pending = ''
  let pendingLevel: StrayOutputLevel = 'log'
  let delivering = false
  let restored = false

  /** Deliver one complete line without letting a broken sink take the app down. */
  const deliver = (level: StrayOutputLevel, line: string): void => {
    if (line === '' || delivering) return
    delivering = true
    try {
      sink(level, line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}…` : line)
    } catch {
      // A diagnostic path that throws would turn a stray log line into a crash.
      // Losing the line is the lesser failure.
    } finally {
      delivering = false
    }
  }

  /** Append text and emit every line it completed; a trailing fragment waits for `restore`. */
  const accept = (level: StrayOutputLevel, text: string): void => {
    if (pending === '') pendingLevel = level
    pending += text
    let newline = pending.indexOf('\n')
    while (newline !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/u, '')
      pending = pending.slice(newline + 1)
      deliver(pendingLevel, line)
      newline = pending.indexOf('\n')
      if (pending === '') pendingLevel = level
    }
    if (pending.length > MAX_LINE_LENGTH) {
      deliver(pendingLevel, pending)
      pending = ''
    }
  }

  /** Patch one console method. */
  const capture = (level: StrayOutputLevel): ((...data: unknown[]) => void) => {
    return (...data: unknown[]): void => {
      accept(level, `${format(...data)}\n`)
    }
  }

  targets.console.log = capture('log')
  targets.console.info = capture('info')
  targets.console.warn = capture('warn')
  targets.console.error = capture('error')
  targets.console.debug = capture('debug')
  targets.stderr.write = (chunk, encodingOrCallback, callback): boolean => {
    accept('log', typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    // Node calls the callback asynchronously even though this write never waits
    // on a device; a caller that sequences on it must keep working.
    const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback
    if (done !== undefined) queueMicrotask(() => { done() })
    return true
  }

  return {
    restore(): void {
      if (restored) return
      restored = true
      if (pending !== '') {
        const line = pending
        pending = ''
        deliver(pendingLevel, line)
      }
      targets.console.log = original.log
      targets.console.info = original.info
      targets.console.warn = original.warn
      targets.console.error = original.error
      targets.console.debug = original.debug
      targets.stderr.write = original.stderrWrite
    },
  }
}
