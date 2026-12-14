import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FeedStatus, TokenGrant } from '../src/sink'
import { flush, liveMessage, makeHarness, retire, start, StubSocket } from './support/harness'

// The engine's lifecycle is one value (issue #29): these pin the transitions
// and the status each phase is allowed to report.
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-08-13T03:00:00.000Z'))
})

afterEach(() => {
  StubSocket.reset()
  vi.useRealTimers()
})

describe('engine lifecycle', () => {
  it('walks idle → starting → running → stopping → stopped', async () => {
    const { engine } = makeHarness()
    expect(engine.currentPhase).toBe('idle')
    expect(engine.currentStatus).toBe('idle')

    const starting = engine.start({ microphone: false })
    expect(engine.currentPhase).toBe('starting')
    expect(engine.currentStatus).toBe('connecting')
    await flush()
    for (const socket of StubSocket.instances) socket.open()
    await starting
    expect(engine.currentPhase).toBe('running')
    expect(engine.currentStatus).toBe('live')

    const stopping = engine.stop()
    expect(engine.currentPhase).toBe('stopping')
    expect(engine.currentStatus).toBe('closed')
    await stopping
    expect(engine.currentPhase).toBe('stopped')
    expect(engine.currentStatus).toBe('closed')
  })

  it('never reports a socket status once stopping, even if a socket closes mid-teardown', async () => {
    const statuses: FeedStatus[] = []
    const { engine } = makeHarness({ onStatus: (status) => statuses.push(status) })
    const [vi] = await start(engine)

    const stopping = engine.stop()
    // A server close landing while the microphone is still being released.
    vi.close({ code: 1006 })
    await stopping
    expect(statuses.at(-1)).toBe('closed')
    expect(statuses.slice(statuses.indexOf('closed'))).toEqual(['closed'])
  })

  it('restarts cleanly from stopped with no store trouble carried over', async () => {
    const { engine, sink } = makeHarness()
    const [vi] = await start(engine)
    // A refused write degrades a feed whose sockets are both up.
    sink.acceptWrites = false
    vi.receive(liveMessage('Hello everyone', 'Xin chào mọi người'))
    await retire()
    expect(engine.currentStatus).toBe('degraded')
    await engine.stop()

    sink.acceptWrites = true
    await start(engine)
    expect(engine.currentPhase).toBe('running')
    expect(engine.currentStatus).toBe('live')
    await engine.stop()
  })

  it("ends in 'moved' when a renewal finds the room taken, and refuses to restart from there", async () => {
    const dead: string[] = []
    const { engine, sink, mint } = makeHarness({ onDead: (reason) => dead.push(reason) })
    const [vi] = await start(engine)

    sink.renewal = 'moved'
    vi.close({ code: 1006 })
    await vi_advance(1_000)

    expect(dead).toEqual(['moved'])
    expect(engine.currentPhase).toBe('moved')
    expect(engine.currentStatus).toBe('unavailable')

    // A restart policy must never answer 'moved'.
    const mintsBefore = mint.calls.length
    await expect(engine.start({ microphone: false })).rejects.toThrow(/moved/)
    expect(mint.calls.length).toBe(mintsBefore)
    expect(engine.currentPhase).toBe('moved')

    // An explicit stop is the deliberate acknowledgement; a fresh run may follow.
    await engine.stop()
    expect(engine.currentPhase).toBe('stopped')
    sink.renewal = 'renewed'
    await start(engine)
    expect(engine.currentPhase).toBe('running')
    await engine.stop()
  })

  it('a start issued from the closed notification waits out the teardown and ends running', async () => {
    let restarting: Promise<void> | null = null
    let restartOnClose = false
    const { engine } = makeHarness({
      onStatus: (status) => {
        if (status !== 'closed' || !restartOnClose) return
        restartOnClose = false
        restarting = engine.start({ microphone: false })
      },
    })
    await start(engine)

    restartOnClose = true
    const stopping = engine.stop()
    expect(restarting).not.toBeNull()
    // The new run has not begun: the teardown is still in flight.
    expect(engine.currentPhase).toBe('stopping')
    await stopping
    await flush()

    const fresh = StubSocket.instances.slice(-2)
    expect(fresh.every((socket) => !socket.closed)).toBe(true)
    for (const socket of fresh) socket.open()
    await restarting
    expect(engine.currentPhase).toBe('running')
    expect(engine.currentStatus).toBe('live')
    expect(fresh.every((socket) => !socket.closed)).toBe(true)
    await engine.stop()
  })

  it('shares one teardown between concurrent stops', async () => {
    const { engine, audio } = makeHarness()
    await start(engine)
    await Promise.all([engine.stop(), engine.stop()])
    expect(audio.closed).toBe(1)
    expect(engine.currentPhase).toBe('stopped')
  })

  describe('overlapping starts', () => {
    /** A mint whose first two calls (the first start's pair) wait on the test. */
    function deferredFirstMint() {
      const held: Array<{ resolve: (grant: TokenGrant) => void; reject: (error: Error) => void; target: string }> = []
      let calls = 0
      const mintToken = (target: string): Promise<TokenGrant> => {
        calls += 1
        const n = calls
        if (n <= 2) return new Promise((resolve, reject) => held.push({ resolve, reject, target }))
        return Promise.resolve({ token: `token-${target}-${n}`, sessionConfig: {} })
      }
      return { mintToken, held }
    }

    it('ignores the superseded start when its mint succeeds late', async () => {
      const { mintToken, held } = deferredFirstMint()
      const { engine } = makeHarness({ mintToken })
      const first = engine.start({ microphone: false })
      await flush()
      expect(held).toHaveLength(2)

      await start(engine)
      const live = StubSocket.instances.slice()
      expect(live).toHaveLength(2)
      expect(engine.currentStatus).toBe('live')

      for (const { resolve, target } of held) resolve({ token: `stale-${target}`, sessionConfig: {} })
      await first
      await flush()

      // No socket opened on the stale grants, and the live run kept its own.
      expect(StubSocket.instances).toHaveLength(2)
      expect(live.every((socket) => !socket.closed)).toBe(true)
      expect(engine.currentPhase).toBe('running')
      expect(engine.currentStatus).toBe('live')
      await engine.stop()
    })

    it('ignores the superseded start when its mint fails late', async () => {
      const { mintToken, held } = deferredFirstMint()
      const { engine, errors } = makeHarness({ mintToken })
      const first = engine.start({ microphone: false })
      await flush()

      await start(engine)
      const live = StubSocket.instances.slice()

      for (const { reject } of held) reject(new Error('mint refused'))
      // Superseded, so it neither rejects nor stops the run that replaced it.
      await expect(first).resolves.toBeUndefined()
      await flush()

      expect(live.every((socket) => !socket.closed)).toBe(true)
      expect(engine.currentPhase).toBe('running')
      expect(engine.currentStatus).toBe('live')
      expect(errors).toEqual([])
      await engine.stop()
    })
  })

  it('ignores audio and frames outside a run', async () => {
    const { engine, audio } = makeHarness()
    engine.pushAudio('before-start')
    await start(engine)
    await engine.stop()
    engine.pushAudio('after-stop')
    expect(audio.pushed).toEqual([])
  })
})

async function vi_advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  await flush()
}
