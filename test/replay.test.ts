import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { replay, type ReplayResult } from './support/replay'

afterEach(() => {
  vi.useRealTimers()
})

const SCENARIOS: Record<string, { name: string; check: (result: ReplayResult) => void }> = {
  'delta-accumulation.jsonl': {
    name: 'accumulates incremental deltas into one sentence, not three',
    check: ({ sink }) => {
      const finals = sink.finals()
      expect(finals).toHaveLength(1)
      expect(finals[0]!.utterance).toMatchObject({
        sourceLang: 'en',
        original: 'Hello everyone, and welcome to the annual forum.',
        translated: 'Xin chào mọi người, và chào mừng đến diễn đàn thường niên.',
      })
    },
  },
  'direction-flip.jsonl': {
    name: 'labels a flipped session by its transcript, not by echo inference',
    check: ({ sink }) => {
      const finals = sink.finals()
      expect(finals).toHaveLength(1)
      expect(finals[0]!.utterance).toMatchObject({
        sourceLang: 'vi',
        original: 'vào đấy đấy.',
        translated: "That's it.",
      })
    },
  },
  'idle-retirement.jsonl': {
    name: 'publishes one utterance per idle gap, the only turn boundary there is',
    check: ({ sink }) => {
      const translations = sink.finals().map((p) => p.utterance.translated)
      expect(translations).toEqual(['Câu không', 'Câu một'])
    },
  },
  'sentence-cap.jsonl': {
    name: 'caps a gapless run at three sentences',
    check: ({ sink }) => {
      const finals = sink.finals()
      expect(finals).toHaveLength(1)
      expect(finals[0]!.utterance.original).toBe('Câu một. Câu hai. Câu ba.')
    },
  },
  'session-closed-rotation.jsonl': {
    name: 'rotates on session.closed and keeps publishing from the replacement',
    check: ({ sink, socketCount }) => {
      expect(socketCount).toBe(3)
      expect(sink.finals().map((p) => p.utterance.translated)).toEqual(['Xin chào'])
    },
  },
  'setup-frame-close.jsonl': {
    name: 'stays bounded when every reconnect closes on the setup frame',
    check: ({ socketCount }) => {
      // vi drops and each reconnect is accepted then closed with no transcript.
      // Five attempts, no more: one initial pair + five vi reconnect sockets.
      expect(socketCount).toBeLessThanOrEqual(2 + 5)
    },
  },
}

describe('frame replay from authored fixtures', () => {
  for (const [file, { name, check }] of Object.entries(SCENARIOS)) {
    it(name, async () => {
      check(await replay(file))
    })
  }

  it('documents every fixture scenario in README.md and replays every *.jsonl file', () => {
    const fixturesDir = fileURLToPath(new URL('./fixtures/live-frames', import.meta.url))
    const files = readdirSync(fixturesDir)
      .filter((f) => !f.startsWith('._') && f.endsWith('.jsonl'))
      .sort()
    const readme = readFileSync(join(fixturesDir, 'README.md'), 'utf8')
    const tableSection = readme.split('## The scenarios')[1] ?? ''
    const documented = [...tableSection.matchAll(/^\|\s*`([^`]+\.jsonl)`\s*\|/gm)]
      .map((m) => m[1]!)
      .sort()
    const replayed = Object.keys(SCENARIOS).sort()

    expect(files.length).toBeGreaterThan(0)
    expect(documented).toEqual(files)
    expect(replayed).toEqual(files)
  })
})
