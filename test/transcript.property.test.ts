/**
 * Property tests for delta accumulation (issue #29).
 *
 * The protocol sends append-only deltas whose boundaries are the model's
 * business, not ours. Whatever the split, the published text must be the text
 * the unsplit stream would have produced: in order, nothing dropped, no
 * spaces inserted at a boundary, and a stutter collapsed even when it
 * straddles two deltas. The sentence cap must hold however the deltas fall.
 */

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { enVi } from '../src/lang/en-vi'
import type { LangTag } from '../src/lang/types'
import { TargetTurnCoordinator, type TurnPublication } from '../src/transcript/coordinator'
import { UtteranceMerger, countSentences, type MergedUtterance } from '../src/transcript/merge'
import { collapseStutter } from '../src/transcript/stutter'

const EN_FILLERS = new Set(enVi.fillerWords!.en)

/** Small vocabularies so repeated words, and therefore stutters, are common. */
const enWord = fc.constantFrom('the', 'the', 'we', 'need', 'this', 'forum', 'welcome', 'everyone', 'and', 'to')
const viWord = fc.constantFrom('cái', 'cái', 'chúng', 'tôi', 'cần', 'diễn', 'đàn', 'chào', 'mừng', 'mọi', 'người', 'và')

const sentence = (word: fc.Arbitrary<string>) =>
  fc
    .tuple(fc.array(word, { minLength: 1, maxLength: 10 }), fc.constantFrom(' ', ', '), fc.constantFrom('', ',', '.', '?'))
    .map(([words, gap, end]) => words.join(gap) + end)

/** Splits `text` at arbitrary code-unit positions; pieces may be empty. */
function splitAt(text: string, cuts: number[]): string[] {
  const points = [...new Set(cuts.map((cut) => cut % (text.length + 1)))].sort((a, b) => a - b)
  const pieces: string[] = []
  let from = 0
  for (const point of points) {
    pieces.push(text.slice(from, point))
    from = point
  }
  pieces.push(text.slice(from))
  return pieces
}

const cuts = fc.array(fc.nat(), { maxLength: 12 })

function merger(): UtteranceMerger {
  return new UtteranceMerger({ pair: enVi.pair, detect: enVi.detect, fillerWords: enVi.fillerWords! })
}

/** Feeds input and output deltas for one target, interleaved by `order`. */
function feed(
  m: UtteranceMerger,
  target: LangTag,
  input: string[],
  output: string[],
  order: boolean[],
): MergedUtterance | null {
  let i = 0
  let o = 0
  let at = 1_000
  let last: MergedUtterance | null = null
  for (const takeInput of [...order, ...Array<boolean>(input.length + output.length).fill(true)]) {
    if (i >= input.length && o >= output.length) break
    const fromInput = (takeInput && i < input.length) || o >= output.length
    const text = fromInput ? input[i++]! : output[o++]!
    last = m.add({
      utteranceId: 'u0',
      targetLang: target,
      ...(fromInput ? { originalText: text } : { translatedText: text }),
      final: false,
      receivedAt: (at += 10),
    })
  }
  return last
}

describe('delta accumulation', () => {
  it('publishes the same utterance however the deltas are split and interleaved', () => {
    fc.assert(
      fc.property(
        sentence(enWord),
        sentence(viWord),
        cuts,
        cuts,
        fc.array(fc.boolean(), { maxLength: 30 }),
        (original, translated, inputCuts, outputCuts, order) => {
          const whole = feed(merger(), 'vi', [original], [translated], [true])
          const split = feed(merger(), 'vi', splitAt(original, inputCuts), splitAt(translated, outputCuts), order)
          // Order of arrival between the two streams changes timestamps only.
          const strip = (u: MergedUtterance | null) => u && { ...u, startedAt: 0, updatedAt: 0 }
          expect(strip(split)).toEqual(strip(whole))
        },
      ),
      { numRuns: 300 },
    )
  })

  it('never inserts a space at a delta boundary', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 2, maxLength: 30 }).filter((s) => !/\s/u.test(s)), cuts, (word, at) => {
        // An unspaced word arriving in pieces stays one word.
        const m = new UtteranceMerger({ pair: enVi.pair, detect: () => 'en', allowSourceOnly: true })
        let merged: MergedUtterance | null = null
        for (const piece of splitAt(word, at)) {
          merged = m.add({ utteranceId: 'u0', targetLang: 'vi', originalText: piece, final: false, receivedAt: 1 }) ?? merged
        }
        if (merged) expect(merged.original).toBe(collapseStutter(word))
      }),
    )
  })
})

describe('collapseStutter', () => {
  const text = fc
    .array(fc.tuple(enWord, fc.constantFrom(' ', ', ', '. ', ' ')), { maxLength: 20 })
    .map((parts) => parts.map(([w, gap]) => w + gap).join('').trim())

  it('is idempotent', () => {
    fc.assert(
      fc.property(text, (t) => {
        const once = collapseStutter(t, EN_FILLERS)
        expect(collapseStutter(once, EN_FILLERS)).toBe(once)
      }),
    )
  })

  it('only removes words, never reorders or invents them', () => {
    fc.assert(
      fc.property(text, (t) => {
        const words = (s: string) => s.match(/\p{L}+/gu) ?? []
        const before = words(t)
        const after = words(collapseStutter(t, EN_FILLERS))
        // `after` is a subsequence of `before`.
        let k = 0
        for (const word of before) if (k < after.length && after[k] === word) k += 1
        expect(k).toBe(after.length)
      }),
    )
  })

  it('leaves no run of three of the same word', () => {
    fc.assert(
      fc.property(text, (t) => {
        const words = (collapseStutter(t, EN_FILLERS).match(/[^\s.?!]+[.?!]?/gu) ?? []).map((w) => w.toLowerCase())
        for (let i = 2; i < words.length; i += 1) {
          const run = [words[i - 2], words[i - 1], words[i]].map((w) => w!.replace(/,$/u, ''))
          // A sentence end breaks a run ("Go. Go. Go." is three sentences).
          if (run.some((w) => /[.?!]$/u.test(w))) continue
          expect(new Set(run).size, collapseStutter(t, EN_FILLERS)).toBeGreaterThan(1)
        }
      }),
    )
  })
})

describe('sentence cap under any delta split', () => {
  const CAP = 3
  // No repeated words here: this property is about the cap, not the stutter.
  const viSentence = fc
    .uniqueArray(viWord, { minLength: 2, maxLength: 5 })
    .map((words) => `Câu ${words.join(' ')}.`)
  const enSentence = fc.array(fc.constantFrom('One', 'two', 'three', 'more', 'words'), { minLength: 1, maxLength: 4 })
    .map((words) => `${words.join(' ')}.`)

  it('never publishes a partial past the cap, and publishes the source in order', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(viSentence, enSentence), { minLength: 1, maxLength: 7 }),
        cuts,
        cuts,
        (sentences, inputCuts, outputCuts) => {
          const source = sentences.map(([vi]) => vi).join(' ')
          const translation = sentences.map(([, en]) => en).join(' ')
          const input = splitAt(source, inputCuts)
          const output = splitAt(translation, outputCuts)
          const c = new TargetTurnCoordinator(1_500, {
            pair: enVi.pair,
            detect: enVi.detect,
            maxUtteranceSentences: CAP,
          })
          const publications: TurnPublication[] = []
          let at = 1_000
          for (let step = 0; step < Math.max(input.length, output.length); step += 1) {
            const inputText = input[step] ?? ''
            const outputText = output[step] ?? ''
            publications.push(
              ...c.accept('en', { ...(inputText ? { inputText } : {}), ...(outputText ? { outputText } : {}) }, (at += 50)),
            )
          }
          publications.push(...c.finalizeIdle(at + 60_000))

          for (const p of publications) {
            if (p.kind === 'partial') expect(countSentences(p.merged.original)).toBeLessThan(CAP)
          }
          // Whatever was published is the source, in order: a prefix of it,
          // because a trailing scrap too short to publish may be retracted.
          const published = publications
            .filter((p): p is Exclude<TurnPublication, { kind: 'retract' }> => p.kind === 'final')
            .map((p) => p.merged.original)
            .join('')
          const squash = (s: string) => s.replace(/\s+/gu, '')
          expect(squash(source).startsWith(squash(published))).toBe(true)
        },
      ),
      { numRuns: 300 },
    )
  })
})
