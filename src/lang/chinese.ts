/**
 * Chinese evidence shared by the packs that include Chinese. Internal: each
 * pack's detector decides what to do with the text that is not Han.
 *
 * The packs interpret Mandarin speech and expect Simplified Chinese, under
 * the tag `'zh'`. Gemini was told "Simplified only" in its prompt; the OpenAI
 * translation model takes no prompt, so which script `zh` output uses is
 * unverified (ADR-001: probe it before a Chinese feed goes live).
 */

import type { LangTag } from './types.js'

export const ZH: LangTag = 'zh'

const HAN = /\p{Script=Han}/gu
const LATIN_WORD = /\p{Script=Latin}+/gu

/** The text with every Han character replaced by a space. */
export function withoutHan(text: string): string {
  return text.replace(HAN, ' ')
}

/**
 * Whether Han characters carry the text.
 *
 * Chinese is written without spaces, so it cannot be counted in whitespace
 * tokens the way English and Vietnamese are: a whole clause is one "token".
 * Each Han character is counted instead, weighed against Latin words, and
 * Han must strictly outnumber them. That is enough for a Chinese line quoting
 * a product name ("我们在 Solana 上部署") to be Chinese, and for an English
 * line that kept a Chinese name ("Welcome to 北京") not to be.
 *
 * The bar was two to one until review found the line it lost: a Vietnamese
 * name is one Latin word per syllable, so "你好，我是Nguyễn Văn Minh" (4 Han
 * against 3 words) failed it, read as Vietnamese in a VI/ZH feed, and was
 * vetoed as an echo — the speaker's own caption with it.
 *
 * One Han character with nothing else is Chinese: neither English nor
 * Vietnamese output carries Han, so it is strong evidence on its own.
 */
export function isHanDominant(text: string): boolean {
  const han = text.match(HAN)?.length ?? 0
  if (han === 0) return false
  const latinWords = withoutHan(text).match(LATIN_WORD)?.length ?? 0
  return han > latinWords
}
