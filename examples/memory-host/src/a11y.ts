import type { LangTag } from '@sqrdao/live-translate'

/**
 * The `lang` attribute for a pack's language tag.
 *
 * The packs produce Simplified Chinese, so `zh` is marked `zh-Hans`: the
 * font stack has no CJK face, and the browser picks its fallback (and its
 * regional glyph forms) from `lang`, as screen readers pick their voice.
 */
export function htmlLang(tag: LangTag | string): string {
  return tag === 'zh' ? 'zh-Hans' : tag
}

/** Vietnamese letters outside ASCII: every Vietnamese run on the page has one. */
const VIETNAMESE = /[À-ỹ]/

/**
 * Splits the page's bilingual strings, written "Vietnamese · English", so the
 * Vietnamese run can carry `lang="vi"` while the rest stays in the page's
 * English. Returns `null` for text that is not in that shape (an email
 * address before the dot, a raw error message), which is rendered as is.
 */
export function splitBilingual(text: string): { vi: string; rest: string } | null {
  const at = text.indexOf(' · ')
  if (at <= 0) return null
  const vi = text.slice(0, at)
  return VIETNAMESE.test(vi) ? { vi, rest: text.slice(at) } : null
}

/** The fields of an utterance the announcer reads. */
export interface AnnounceableUtterance {
  utteranceId: string
  final: boolean
  translated: string
}

/**
 * Decides which captions a screen reader hears.
 *
 * Partials rewrite a caption every 100 ms; announcing each one would bury the
 * listener. Only a final utterance with a translation is announced, and only
 * once, however often the engine republishes it afterwards.
 */
export class CaptionAnnouncements {
  private readonly announced = new Set<string>()

  /** The text to announce for this update, or `null` for none. */
  take(u: AnnounceableUtterance): string | null {
    const text = u.translated.trim()
    if (!u.final || !text || this.announced.has(u.utteranceId)) return null
    this.announced.add(u.utteranceId)
    return text
  }

  /** A retracted utterance may come back under the same id. */
  retract(utteranceId: string): void {
    this.announced.delete(utteranceId)
  }

  /** A new run restarts utterance ids at `u0`. */
  reset(): void {
    this.announced.clear()
  }
}
