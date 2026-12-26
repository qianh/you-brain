// Extracted from yetone/alma e41fc31, shared/lib/herdr/terminal.ts (MIT, see LICENSE).
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The text's characters (grapheme clusters, as Swift counts them). */
export function graphemes(s: string): string[] {
    const out: string[] = [];
    for (const seg of segmenter.segment(s)) out.push(seg.segment);
    return out;
}

const WIDE_RANGES: [number, number][] = [
    [0x1100, 0x115f],
    [0x2e80, 0x303e],
    [0x3041, 0x33ff],
    [0x3400, 0x4dbf],
    [0x4e00, 0x9fff],
    [0xa000, 0xa4cf],
    [0xac00, 0xd7a3],
    [0xf900, 0xfaff],
    [0xfe30, 0xfe4f],
    [0xff00, 0xff60],
    [0xffe0, 0xffe6],
    [0x20000, 0x3fffd],
];
const EMOJI_PRESENTATION = /^\p{Emoji_Presentation}/u;

/** 2 for East Asian wide characters and emoji, otherwise 1. */
export function cellWidth(ch: string): number {
    const first = ch.codePointAt(0) ?? 0;
    // eslint-disable-next-line no-control-regex
    if (/^[\x00-\x7f]*$/.test(ch)) return 1;
    if (ch.includes('️') || EMOJI_PRESENTATION.test(ch)) return 2;
    for (const [lo, hi] of WIDE_RANGES) if (first >= lo && first <= hi) return 2;
    return 1;
}

export const textWidth = (s: string) => graphemes(s).reduce((n, ch) => n + cellWidth(ch), 0);
