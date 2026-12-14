import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FeedStatus } from '../src/sink'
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
