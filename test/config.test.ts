import { describe, expect, it } from 'vitest'

import { DEFAULT_TRANSCRIPTION_MODEL, assertModelConfigured, buildLiveSessionConfig } from '../src/openai/config'
import { enVi } from '../src/lang/en-vi'
import { enZh } from '../src/lang/en-zh'
import type { LanguagePack } from '../src/lang/types'

const MODEL = 'gpt-realtime-translate'

describe('the translation session pinned into the client secret', () => {
  it('pins the model, the source transcription and the target language', () => {
    expect(buildLiveSessionConfig({ model: MODEL, languages: enVi, target: 'vi' })).toEqual({
      model: MODEL,
      audio: {
        input: {
          transcription: { model: DEFAULT_TRANSCRIPTION_MODEL },
          noise_reduction: { type: 'near_field' },
        },
        output: { language: 'vi' },
      },
    })
  })

  it('writes one session per target: the same pair, a different output language', () => {
    const vi = buildLiveSessionConfig({ model: MODEL, languages: enVi, target: 'vi' })
    const en = buildLiveSessionConfig({ model: MODEL, languages: enVi, target: 'en' })
    expect((vi.audio as { output: unknown }).output).toEqual({ language: 'vi' })
    expect((en.audio as { output: unknown }).output).toEqual({ language: 'en' })
  })

  it('sends the pack tag as the output language code, zh included', () => {
    const zh = buildLiveSessionConfig({ model: MODEL, languages: enZh, target: 'zh' })
    expect((zh.audio as { output: unknown }).output).toEqual({ language: 'zh' })
  })

  it('carries no instruction: the translation model takes no prompt', () => {
    const config = buildLiveSessionConfig({ model: MODEL, languages: enVi, target: 'vi' })
    expect(config).not.toHaveProperty('instructions')
    expect(config).not.toHaveProperty('systemInstruction')
  })

  it('takes a transcription model override, and ignores a blank one', () => {
    const custom = buildLiveSessionConfig({ model: MODEL, languages: enVi, target: 'vi', transcriptionModel: 'gpt-live-transcribe' })
    expect((custom.audio as { input: { transcription: unknown } }).input.transcription).toEqual({ model: 'gpt-live-transcribe' })
    const blank = buildLiveSessionConfig({ model: MODEL, languages: enVi, target: 'vi', transcriptionModel: '  ' })
    expect((blank.audio as { input: { transcription: unknown } }).input.transcription).toEqual({
      model: DEFAULT_TRANSCRIPTION_MODEL,
    })
  })
})

describe('input validation', () => {
  it('refuses a target outside the pair', () => {
    expect(() => buildLiveSessionConfig({ model: MODEL, languages: enVi, target: 'zh' })).toThrow()
  })

  it('refuses a pack with no display name for the target', () => {
    const nameless: LanguagePack = { ...enVi, names: { en: 'English' } }
    expect(() => buildLiveSessionConfig({ model: MODEL, languages: nameless, target: 'vi' })).toThrow(/display name/)
  })

  it('refuses an unconfigured model', () => {
    expect(() => assertModelConfigured(undefined)).toThrow(/not configured/)
    expect(() => assertModelConfigured('  ')).toThrow(/not configured/)
    expect(() => assertModelConfigured(MODEL)).not.toThrow()
  })
})
