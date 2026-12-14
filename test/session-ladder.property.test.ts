/**
 * Model-based tests for the reconnect ladder (issue #29).
 *
 * fast-check drives a `LiveSessionManager` through random sequences of server
 * drops, reconnects landing or failing, `session.closed` rotations,
 * transcripts, error events, waits and stops, and checks the invariants the
 * comments in `session/live-session.ts` promise after every step:
 *
 *  - a target never makes more than `RECONNECT_MAX_ATTEMPTS` backed-off
 *    reconnects without a transcript in between;
 *  - `session.closed` never spends that budget;
 *  - after `'moved'` nothing reconnects or re-mints;
 *  - `stop()` leaves no timer behind, and nothing reconnects after it;
 *  - `onDead` fires at most once per `start()`.
 */

import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { enVi } from '../src/lang/en-vi'
import type { LangTag } from '../src/lang/types'
import { LiveSessionManager, RECONNECT_BASE_DELAY_MS, RECONNECT_MAX_ATTEMPTS } from '../src/session/live-session'
import type { TokenGrant } from '../src/sink'
import { flush, RecordingAudioFeed, StubSocket } from './support/harness'

afterEach(() => {
  StubSocket.reset()
  vi.useRealTimers()
})

type Command =
  | { kind: 'drop'; target: LangTag; code: number }
  | { kind: 'land'; target: LangTag }
  | { kind: 'fail'; target: LangTag }
  | { kind: 'rotate'; target: LangTag }
  | { kind: 'text'; target: LangTag }
  | { kind: 'error'; target: LangTag }
  | { kind: 'wait'; ms: number }
  /** Wait out the top rung, then fail every reconnect it made: walks the ladder of a network-wide outage. */
  | { kind: 'rung' }
  /** A drop followed by `rungs` failed reconnects: makes deep ladders common, not lucky. */
  | { kind: 'outage'; target: LangTag; rungs: number }
  | { kind: 'stop' }

const target = fc.constantFrom<LangTag>(...enVi.pair)
const command: fc.Arbitrary<Command> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant('drop' as const), target, code: fc.constantFrom(1000, 1006, 1011) }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant('land' as const), target }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant('fail' as const), target }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant('rotate' as const), target }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant('text' as const), target }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant('error' as const), target }), weight: 1 },
  // Long enough to fire the top of the ladder (16 s), short enough to land mid-way.
  { arbitrary: fc.record({ kind: fc.constant('wait' as const), ms: fc.integer({ min: 0, max: 20_000 }) }), weight: 4 },
  { arbitrary: fc.constant({ kind: 'rung' as const }), weight: 4 },
  {
    arbitrary: fc.record({ kind: fc.constant('outage' as const), target, rungs: fc.integer({ min: 0, max: RECONNECT_MAX_ATTEMPTS + 3 }) }),
    weight: 3,
  },
)

/**
 * A run: random steps, with at most one `stop()` somewhere in them (a stop
 * on every few steps would end most runs before any ladder is walked).
 */
const run: fc.Arbitrary<Command[]> = fc
  .tuple(fc.array(command, { minLength: 1, maxLength: 60 }), fc.option(fc.nat(), { nil: undefined }))
  .map(([steps, stopAt]) => {
    if (stopAt === undefined) return steps
    const at = stopAt % (steps.length + 1)
    return [...steps.slice(0, at), { kind: 'stop' as const }, ...steps.slice(at)]
  })

class World {
  readonly sockets = new Map<LangTag, StubSocket[]>()
  readonly mints = new Map<LangTag, number>()
  /** Mints made while timers ran: the backed-off reconnects (the mint never throws, so rotations are the only others). */
  readonly ladderMints = new Map<LangTag, number>()
  readonly dead: string[] = []
  readonly manager: LiveSessionManager
  private renewals = 0
  private inWait = false

  constructor(movedAfterRenewals: number) {
    for (const t of enVi.pair) {
      this.sockets.set(t, [])
      this.mints.set(t, 0)
      this.ladderMints.set(t, 0)
    }
    this.manager = new LiveSessionManager({
      pair: enVi.pair,
      mintToken: async (t: LangTag): Promise<TokenGrant> => {
        this.mints.set(t, this.mints.get(t)! + 1)
        if (this.inWait) this.ladderMints.set(t, this.ladderMints.get(t)! + 1)
        return { token: `token-${t}`, sessionConfig: {} }
      },
      createChannel: ({ token }) => {
        const socket = new StubSocket(token)
        this.sockets.get(token.slice('token-'.length))!.push(socket)
        return socket
      },
      audio: new RecordingAudioFeed(),
      authorityValid: () => true,
      adoptRenewal: () => (++this.renewals > movedAfterRenewals ? 'moved' : 'renewed'),
      onMessage: () => {},
      onReconnected: () => {},
      onSocketError: () => {},
      onSocketClose: () => {},
      onDead: (reason) => this.dead.push(reason),
      onFailure: () => {},
      onSessionError: () => {},
    })
  }

  async start(): Promise<void> {
    const grants = Object.fromEntries(enVi.pair.map((t) => [t, { token: `token-${t}`, sessionConfig: {} }]))
    const starting = this.manager.start(grants)
    await flush()
    for (const socket of this.allSockets()) socket.open()
    await starting
  }

  allSockets(): StubSocket[] {
    return [...this.sockets.values()].flat()
  }

  /** The target's socket the server can talk on: opened and not closed. */
  open(t: LangTag): StubSocket | undefined {
    return this.sockets.get(t)!.filter((s) => s.readyState === StubSocket.OPEN && !s.closed).at(-1)
  }

  /** A reconnect's socket still connecting. */
  pending(t: LangTag): StubSocket | undefined {
    return this.sockets.get(t)!.filter((s) => s.readyState !== StubSocket.OPEN && !s.closed).at(-1)
  }

  async run(c: Command): Promise<void> {
    switch (c.kind) {
      case 'drop':
        this.open(c.target)?.close({ code: c.code })
        break
      case 'land':
        this.pending(c.target)?.open()
        break
      case 'fail':
        // Accepted, then closed at once with no transcript: the PROTOCOL CAVEAT case.
        this.pending(c.target)?.close({ code: 1011 })
        break
      case 'rotate':
        this.open(c.target)?.receive({ type: 'session.closed' })
        break
      case 'text':
        this.open(c.target)?.receive({ type: 'session.input_transcript.delta', delta: 'Xin chào' })
        break
      case 'error':
        this.open(c.target)?.receive({ type: 'error', error: { message: 'recoverable' } })
        break
      case 'wait':
        this.inWait = true
        try {
          await vi.advanceTimersByTimeAsync(c.ms)
        } finally {
          this.inWait = false
        }
        break
      case 'rung':
        await this.run({ kind: 'wait', ms: RECONNECT_BASE_DELAY_MS * 2 ** (RECONNECT_MAX_ATTEMPTS - 1) })
        for (const t of enVi.pair) await this.run({ kind: 'fail', target: t })
        break
      case 'outage':
        await this.run({ kind: 'drop', target: c.target, code: 1006 })
        for (let rung = 0; rung < c.rungs; rung += 1) await this.run({ kind: 'rung' })
        break
      case 'stop':
        this.manager.stop()
        break
      default:
        return c satisfies never
    }
    await flush()
  }
}

async function withFakeTimers<T>(body: () => Promise<T>): Promise<T> {
  StubSocket.reset()
  vi.useFakeTimers()
  try {
    return await body()
  } finally {
    vi.clearAllTimers()
    vi.useRealTimers()
    StubSocket.reset()
  }
}

describe('reconnect ladder, model-based', () => {
  it('holds every invariant over random drop / reconnect / rotation / stop sequences', async () => {
    await fc.assert(
      fc.asyncProperty(
        run,
        // Usually the room stays ours; sometimes a renewal finds it moved.
        fc.oneof(
          { arbitrary: fc.constant(Number.POSITIVE_INFINITY), weight: 3 },
          { arbitrary: fc.integer({ min: 0, max: 12 }), weight: 1 },
        ),
        async (commands, movedAfterRenewals) =>
          withFakeTimers(async () => {
            const w = new World(movedAfterRenewals)
            await w.start()
            // Ladder mints counted at the last transcript each target delivered.
            const ladderAtText = new Map(enVi.pair.map((t) => [t, 0]))
            let frozen: { mints: number; sockets: number } | null = null

            for (const c of commands) {
              const deliversText = c.kind === 'text' && w.open(c.target) !== undefined
              await w.run(c)
              if (deliversText) ladderAtText.set(c.target, w.ladderMints.get(c.target)!)

              for (const t of enVi.pair) {
                // The budget: never more than the ceiling between transcripts.
                expect(w.ladderMints.get(t)! - ladderAtText.get(t)!).toBeLessThanOrEqual(RECONNECT_MAX_ATTEMPTS)
              }
              expect(w.dead.length).toBeLessThanOrEqual(1)

              const phase = w.manager.currentPhase
              if (phase === 'stopped' || phase === 'moved') {
                // Nothing outlives a stop or a move: no timer, no mint, no socket.
                expect(vi.getTimerCount()).toBe(0)
                const now = { mints: [...w.mints.values()].reduce((a, b) => a + b, 0), sockets: w.allSockets().length }
                frozen ??= now
                expect(now).toEqual(frozen)
                expect(w.allSockets().every((s) => s.closed || s.onclose === null)).toBe(true)
              }
              if (w.dead.includes('moved')) expect(phase === 'moved' || phase === 'stopped').toBe(true)
            }
          }),
      ),
      { numRuns: 200 },
    )
  })

  it('never spends the budget on session.closed, however many rotations come first', async () => {
    await fc.assert(
      fc.asyncProperty(
        target,
        fc.array(fc.integer({ min: 0, max: 30_000 }), { minLength: 1, maxLength: 30 }),
        async (t, gaps) =>
          withFakeTimers(async () => {
            const w = new World(Number.POSITIVE_INFINITY)
            await w.start()
            // Rotation after rotation, with no transcript ever: a break, or
            // the model correctly emitting nothing against the silence stream.
            for (const gap of gaps) {
              await w.run({ kind: 'wait', ms: gap })
              await w.run({ kind: 'rotate', target: t })
              await w.run({ kind: 'land', target: t })
            }
            expect(w.ladderMints.get(t)).toBe(0)
            expect(w.dead).toEqual([])
            expect(w.mints.get(t)).toBe(gaps.length)

            // The whole ladder is still there: a real drop now gets every attempt.
            await w.run({ kind: 'drop', target: t, code: 1006 })
            for (let attempt = 0; attempt < RECONNECT_MAX_ATTEMPTS + 2; attempt += 1) {
              await w.run({ kind: 'wait', ms: RECONNECT_BASE_DELAY_MS * 2 ** attempt })
              await w.run({ kind: 'fail', target: t })
            }
            expect(w.ladderMints.get(t)).toBe(RECONNECT_MAX_ATTEMPTS)
            expect(vi.getTimerCount()).toBe(0)
          }),
      ),
      { numRuns: 60 },
    )
  })
})
