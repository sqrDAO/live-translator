import { describe, expect, it } from 'vitest'
import { CaptionAnnouncements, htmlLang, splitBilingual } from '../src/a11y'

describe('htmlLang', () => {
  it('marks Chinese as Simplified and passes the others through', () => {
    expect(htmlLang('zh')).toBe('zh-Hans')
    expect(htmlLang('vi')).toBe('vi')
    expect(htmlLang('en')).toBe('en')
  })
})

describe('splitBilingual', () => {
  it('splits a Vietnamese run from its English gloss', () => {
    expect(splitBilingual('Nhập email · Enter your email address.')).toEqual({
      vi: 'Nhập email',
      rest: ' · Enter your email address.',
    })
  })

  it('leaves text that does not open with Vietnamese alone', () => {
    expect(splitBilingual('someone@example.com · approved accounts only')).toBeNull()
    expect(splitBilingual('Firebase: Error (auth/network-request-failed).')).toBeNull()
    expect(splitBilingual(' · leading separator')).toBeNull()
  })
})

describe('CaptionAnnouncements', () => {
  const u = (utteranceId: string, final: boolean, translated: string) => ({ utteranceId, final, translated })

  it('announces a final translation once, and no partials', () => {
    const a = new CaptionAnnouncements()
    expect(a.take(u('u0', false, 'Xin'))).toBeNull()
    expect(a.take(u('u0', false, 'Xin chào'))).toBeNull()
    expect(a.take(u('u0', true, 'Xin chào'))).toBe('Xin chào')
    expect(a.take(u('u0', true, 'Xin chào các bạn'))).toBeNull()
  })

  it('waits for a final utterance that arrives without a translation', () => {
    const a = new CaptionAnnouncements()
    expect(a.take(u('u1', true, '  '))).toBeNull()
    expect(a.take(u('u1', true, 'Hello'))).toBe('Hello')
  })

  it('announces again after a retraction or a new run', () => {
    const a = new CaptionAnnouncements()
    a.take(u('u0', true, 'One'))
    a.retract('u0')
    expect(a.take(u('u0', true, 'Two'))).toBe('Two')
    a.reset()
    expect(a.take(u('u0', true, 'Three'))).toBe('Three')
  })
})
