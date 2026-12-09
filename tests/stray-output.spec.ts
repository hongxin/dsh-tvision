/**
 * Screen-output guard tests.
 *
 * The failure this covers was visible on a real pty and invisible to every
 * renderer test: the DeepSeek provider reports a successful model listing with
 * `console.error`, and that line lands on the alternate screen that tvision is
 * painting cell by cell. These tests drive the guard through the same calls the
 * provider makes and assert that the terminal sinks see nothing.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  captureStrayOutput,
  type StrayOutputLevel,
  type StrayOutputTargets,
} from '../src/term/stray-output.ts'

/** One captured line. */
interface Captured {
  level: StrayOutputLevel
  line: string
}

/**
 * A guard over fake console and stderr sinks that record any call which
 * escapes the guard.
 * @returns The guard, the fake console and stderr, and both records.
 */
function build(): {
  guard: ReturnType<typeof captureStrayOutput>
  fakeConsole: StrayOutputTargets['console']
  fakeStderr: StrayOutputTargets['stderr']
  captured: Captured[]
  escaped: string[]
} {
  const escaped: string[] = []
  const captured: Captured[] = []
  const fakeConsole = {
    log: (...data: unknown[]) => { escaped.push(`log:${data.join(' ')}`) },
    info: (...data: unknown[]) => { escaped.push(`info:${data.join(' ')}`) },
    warn: (...data: unknown[]) => { escaped.push(`warn:${data.join(' ')}`) },
    error: (...data: unknown[]) => { escaped.push(`error:${data.join(' ')}`) },
    debug: (...data: unknown[]) => { escaped.push(`debug:${data.join(' ')}`) },
  }
  const fakeStderr = {
    write: (chunk: string | Uint8Array): boolean => {
      escaped.push(`stderr:${String(chunk)}`)
      return true
    },
  }
  const guard = captureStrayOutput(
    (level, line) => { captured.push({ level, line }) },
    {
      console: fakeConsole as StrayOutputTargets['console'],
      stderr: fakeStderr as StrayOutputTargets['stderr'],
    },
  )
  return { guard, fakeConsole: fakeConsole as StrayOutputTargets['console'], fakeStderr, captured, escaped }
}

describe('captureStrayOutput', () => {
  it('takes every console level off the terminal', () => {
    const { guard, fakeConsole, captured, escaped } = build()
    fakeConsole.log('plain', 1)
    fakeConsole.info('info')
    fakeConsole.warn('%s', 'warned')
    fakeConsole.error('failed')
    fakeConsole.debug('debug')
    expect(captured).toEqual([
      { level: 'log', line: 'plain 1' },
      { level: 'info', line: 'info' },
      { level: 'warn', line: 'warned' },
      { level: 'error', line: 'failed' },
      { level: 'debug', line: 'debug' },
    ])
    expect(escaped).toEqual([])
    guard.restore()
  })

  it('captures the model-listing line that used to paint over the frame', () => {
    const { guard, fakeConsole, captured, escaped } = build()
    fakeConsole.error('[llm-deepseek-api-key] model listing from https://api.deepseek.com/models loaded 2 model(s), skipped 0 row(s)')
    expect(captured).toEqual([{
      level: 'error',
      line: '[llm-deepseek-api-key] model listing from https://api.deepseek.com/models loaded 2 model(s), skipped 0 row(s)',
    }])
    expect(escaped).toEqual([])
    guard.restore()
  })

  it('splits raw stderr chunks into lines and flushes the final fragment on restore', () => {
    const { guard, fakeStderr, captured, escaped } = build()
    fakeStderr.write('[a] one\n[a] two\npart')
    expect(captured).toEqual([
      { level: 'log', line: '[a] one' },
      { level: 'log', line: '[a] two' },
    ])
    guard.restore()
    expect(captured.at(-1)).toEqual({ level: 'log', line: 'part' })
    expect(escaped).toEqual([])
  })

  it('calls a write callback asynchronously and reports success', async () => {
    const { guard, fakeStderr } = build()
    const callback = vi.fn()
    expect(fakeStderr.write('line\n', callback)).toBe(true)
    expect(callback).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(callback).toHaveBeenCalledTimes(1)
    guard.restore()
  })

  it('does not recurse when the sink writes to stderr itself', () => {
    const escaped: string[] = []
    const fakeStderr = {
      write: (chunk: string | Uint8Array): boolean => {
        escaped.push(String(chunk))
        return true
      },
    }
    const captured: Captured[] = []
    const guard = captureStrayOutput(
      (level, line) => {
        captured.push({ level, line })
        // A logger exporter that writes back to console/stderr would otherwise
        // re-enter this guard with the line it is already delivering.
        fakeStderr.write('from the sink\n')
      },
      {
        console: {
          log: () => {}, info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
        },
        stderr: fakeStderr as StrayOutputTargets['stderr'],
      },
    )
    fakeStderr.write('outer\n')
    expect(captured).toEqual([{ level: 'log', line: 'outer' }])
    expect(escaped).toEqual([])
    guard.restore()
  })

  it('gives the original sinks back, and restoring twice is harmless', () => {
    const { guard, fakeConsole, fakeStderr, escaped } = build()
    guard.restore()
    guard.restore()
    fakeConsole.error('late error')
    fakeStderr.write('late line\n')
    expect(escaped).toEqual(['error:late error', 'stderr:late line\n'])
  })

  it('bounds a line that never ends', () => {
    const { guard, fakeStderr, captured, escaped } = build()
    fakeStderr.write('x'.repeat(5000))
    expect(captured).toHaveLength(1)
    expect(captured[0]?.level).toBe('log')
    expect(captured[0]?.line.endsWith('…')).toBe(true)
    expect((captured[0]?.line.length ?? 0)).toBeLessThan(5000)
    expect(escaped).toEqual([])
    guard.restore()
  })

  it('drops blank console lines instead of emitting empty records', () => {
    const { guard, fakeConsole, captured, escaped } = build()
    fakeConsole.error('')
    expect(captured).toEqual([])
    expect(escaped).toEqual([])
    guard.restore()
  })
})
