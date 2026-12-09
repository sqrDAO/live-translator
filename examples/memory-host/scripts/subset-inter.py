"""Rebuilds public/fonts/InterVariable-4.1-latin-vi.woff2 from the official Inter release.

The page self-hosts one Inter file instead of loading Google Fonts: one less
origin and no render-blocking cross-origin stylesheet before the font request.
The file is cut down to what the page draws, so it can be preloaded:

- Latin and Vietnamese only. Chinese captions fall back to the system's CJK
  font, as they did with Google Fonts (Inter has no Han glyphs).
- `opsz` pinned to its default (14) and `wght` limited to 400..700, the same
  instance Google Fonts served for `Inter:wght@400..700`.
- fontTools' default layout features (kerning, marks, contextual alternates);
  the page turns on no others.

Usage (needs `pip install fonttools brotli`):

    gh release download v4.1 -R rsms/inter -p Inter-4.1.zip
    # sha256 9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e
    unzip Inter-4.1.zip InterVariable.ttf LICENSE.txt
    python3 scripts/subset-inter.py InterVariable.ttf public/fonts/InterVariable-4.1-latin-vi.woff2

The file name carries the Inter version because `/fonts/` is served immutable
(see the root `vercel.json`): a new cut needs a new name. Keep UNICODE_RANGE in
step with the `unicode-range` in `src/fonts.css`.
"""

import sys

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

# Google Fonts' `latin` and `vietnamese` subsets, plus the arrows the
# direction labels use (→; ⇄ is not in Inter and falls back either way).
UNICODE_RANGE = (
    'U+0000-00FF,U+0102-0103,U+0110-0111,U+0128-0129,U+0131,U+0152-0153,'
    'U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+02BB-02BC,U+02C6,U+02DA,U+02DC,'
    'U+0300-0304,U+0308-0309,U+0323,U+0329,U+1EA0-1EF9,U+2000-206F,'
    'U+20AB-20AC,U+2122,U+2190-2193,U+21C4,U+2212,U+2215,U+FEFF,U+FFFD'
)


def codepoints(ranges: str) -> list[int]:
    points: list[int] = []
    for part in ranges.split(','):
        first, _, last = part.removeprefix('U+').partition('-')
        points += range(int(first, 16), int(last or first, 16) + 1)
    return points


def main(source: str, target: str) -> None:
    font = TTFont(source)
    options = subset.Options()
    options.name_IDs = ['*']  # keep the copyright and license records
    options.notdef_outline = True
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=codepoints(UNICODE_RANGE))
    # Subset before instancing: fontTools 4.69 fails the other way round.
    subsetter.subset(font)
    font = instancer.instantiateVariableFont(font, {'opsz': 14, 'wght': (400, 700)})
    font.flavor = 'woff2'
    font.save(target)


if __name__ == '__main__':
    main(*sys.argv[1:3])
