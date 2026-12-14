/**
 * Generated frame sequences through the replay harness (issue #29).
 *
 * The authored fixtures pin named scenarios; this drives the real engine with
 * random delta streams, gaps, rotations and drops on the same fake clock, and
 * checks what any host's surface relies on, whatever the model sends:
 *
 *  - an utterance is finalized at most once;
 *  - nothing is published for an utterance after it was retracted;
 *  - no partial follows the final of the same utterance;
 *  - the feed ends `closed`.
 */

import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { LangTag } from '../src/lang/types'
import type { PublishableUtterance } from '../src/sink'
import { RecordingSink } from './support/harness'
import { replayRecords, type ReplayRecord } from './support/replay'
import { InputTranscriptDelta, OutputTranscriptDelta, ServerEvent } from './support/server-events'
import * as v from 'valibot'

afterEach(() => {
  vi.useRealTimers()
})

type Logged = { op: 'publish'; id: string; final: boolean } | { op: 'retract'; id: string }

/** Records publishes and retractions in one ordered log. */
class LoggingSink extends RecordingSink {
  readonly log: Logged[] = []

  override async publish(utterance: PublishableUtterance, final: boolean): Promise<boolean> {
    this.log.push({ op: 'publish', id: utterance.utteranceId, final })
    return super.publish(utterance, final)
  }

  override async retract(utteranceId: string): Promise<void> {
    this.log.push({ op: 'retract', id: utteranceId })
    return super.retract(utteranceId)
  }
}

const target = fc.constantFrom<LangTag>('en', 'vi')
// Sentence ends are common so the three-sentence cap fires mid-stream, not
// only idle retirement; stutters and empty deltas are in the mix too.
const phrase = fc.constantFrom(
  'Hello everyone,', ' and welcome', ' to the forum.', ' Thank you.', ' We need this.', ' Yes.',
  'Xin chào mọi người,', ' và chào mừng', ' đến diễn đàn.', ' Cảm ơn.', ' Chúng tôi cần.', ' Vâng.',
  ' the the the', ' cái cái', '', ' ',
)

type Step =
  | { kind: 'delta'; gap: number; target: LangTag; stream: 'input' | 'output'; text: string }
  | { kind: 'rotate'; gap: number; target: LangTag }
  | { kind: 'drop'; gap: number; target: LangTag }

// Mostly inside the 250 ms partial interval, sometimes past the 1.5 s idle
// threshold, occasionally past a whole reconnect.
const gap = fc.oneof(
  { arbitrary: fc.integer({ min: 0, max: 300 }), weight: 6 },
  { arbitrary: fc.integer({ min: 300, max: 2_000 }), weight: 2 },
  { arbitrary: fc.integer({ min: 2_000, max: 12_000 }), weight: 1 },
)
const step: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant('delta' as const), gap, target, stream: fc.constantFrom('input' as const, 'output' as const), text: phrase }), weight: 12 },
  { arbitrary: fc.record({ kind: fc.constant('rotate' as const), gap, target }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant('drop' as const), gap, target }), weight: 1 },
)

function toRecords(steps: Step[]): ReplayRecord[] {
  const records: ReplayRecord[] = []
  let at = 0
  // The reference requires an `event_id` on every server event.
  let events = 0
  const eventId = () => `event_${(events += 1)}`
  for (const s of steps) {
    at += s.gap
    switch (s.kind) {
      case 'delta':
        records.push({
          atMs: at,
          target: s.target,
          frame: { type: `session.${s.stream}_transcript.delta`, event_id: eventId(), delta: s.text },
        })
        break
      case 'rotate':
        // Rotation re-mints at once; the replacement lands shortly after.
        records.push({ atMs: at, target: s.target, frame: { type: 'session.closed', event_id: eventId() } })
        records.push({ atMs: (at += 100), reopen: { target: s.target } })
        break
      case 'drop':
        // The first backed-off reconnect fires after 1 s and lands.
        records.push({ atMs: at, close: { target: s.target, code: 1006 } })
        records.push({ atMs: (at += 1_100), reopen: { target: s.target } })
        break
      default:
        return s satisfies never
    }
  }
  return records
}

describe('generated frame sequences through the replay harness', () => {
  it('generates only schema-conforming frames', () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 30 }), (steps) => {
        for (const record of toRecords(steps)) {
          if (record.frame) expect(v.is(ServerEvent, record.frame)).toBe(true)
        }
      }),
    )
    expect(InputTranscriptDelta.entries.type.literal).toBe('session.input_transcript.delta')
    expect(OutputTranscriptDelta.entries.type.literal).toBe('session.output_transcript.delta')
  })

  it('keeps the sink invariants for any frame sequence', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 40 }), async (steps) => {
        await replaySteps(steps)
      }),
      { numRuns: 120 },
    )
  }, 60_000)

  // The property holds vacuously for a sequence that finalizes or retracts
  // nothing, so the two paths it guards are pinned here deterministically
  // rather than hoped for in a random batch.
  it('keeps the invariants on a sequence that retracts a published partial', async () => {
    const { finalized, retracted } = await replaySteps([
      // A partial publishes, then the turn retires unpublishable (an echo
      // with no translation), so the partial must come down.
      delta('vi', 'input', 'Blockchain blockchain'),
      delta('vi', 'output', 'Karaoke karaoke'),
      delta('en', 'input', 'Blockchain blockchain', 300),
      delta('en', 'output', 'Karaoke karaoke'),
      delta('vi', 'input', '', 2_000),
    ])
    expect(retracted.size).toBeGreaterThan(0)
    expect(finalized.size).toBe(0)
  })

  it('keeps the invariants on a sequence that publishes a final', async () => {
    const { finalized, retracted } = await replaySteps([
      delta('vi', 'input', 'Hello everyone,'),
      delta('vi', 'output', 'Xin chào mọi người,'),
      delta('en', 'input', 'Hello everyone,', 100),
      delta('en', 'output', 'Hello everyone,'),
      delta('vi', 'input', '', 2_000),
    ])
    expect(finalized.size).toBeGreaterThan(0)
    expect(retracted.size).toBe(0)
  })
})

function delta(target: LangTag, stream: 'input' | 'output', text: string, gap = 0): Step {
  return { kind: 'delta', gap, target, stream, text }
}

/**
 * Replays one sequence and checks every invariant on it alone, so a failure
 * is attributed to (and shrunk to) the sequence that caused it.
 */
async function replaySteps(steps: Step[]): Promise<{ finalized: Set<string>; retracted: Set<string> }> {
  const sink = new LoggingSink()
  const { errors } = await replayRecords(toRecords(steps), { sink })
  expect(errors).toEqual([])

  const finalized = new Set<string>()
  const retracted = new Set<string>()
  for (const entry of sink.log) {
    if (entry.op === 'retract') {
      retracted.add(entry.id)
      continue
    }
    expect(retracted.has(entry.id), `publish of ${entry.id} after its retraction`).toBe(false)
    expect(finalized.has(entry.id), `${entry.final ? 'second final' : 'partial after final'} for ${entry.id}`).toBe(false)
    if (entry.final) finalized.add(entry.id)
  }
  expect(sink.statuses.at(-1)).toBe('closed')
  return { finalized, retracted }
}
