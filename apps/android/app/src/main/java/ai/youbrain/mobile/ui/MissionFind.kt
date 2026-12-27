// From Alma AgentFind.kt (MIT), copyright (c) 2025-2026 yetone.
// See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import java.text.Normalizer
import java.util.Locale

internal object MissionFind {
    private val quotes = mapOf(
        '‘' to '\'', '’' to '\'', '‚' to '\'', '‛' to '\'', '′' to '\'',
        '“' to '"', '”' to '"', '„' to '"', '‟' to '"', '″' to '"',
    )

    /** The text as find compares it: a curly quote as the straight one
     *  typed for it, so "don't" finds a reply's "don’t". One UTF-16 unit
     *  for one, so ranges stay put. */
    fun fold(s: String): String {
        if (s.none { it in quotes }) return s
        val out = CharArray(s.length) { quotes[s[it]] ?: s[it] }
        return String(out)
    }

    private fun isMark(cp: Int): Boolean = when (Character.getType(cp).toByte()) {
        Character.NON_SPACING_MARK, Character.ENCLOSING_MARK, Character.COMBINING_SPACING_MARK -> true
        else -> false
    }

    /** A text as compared: each character with its accents dropped and
     *  lowercased, and for each compared unit where it came from. */
    private class Keyed(val key: String, val start: IntArray, val end: IntArray)

    private fun keyed(s: String): Keyed {
        val key = StringBuilder(s.length)
        var start = IntArray(s.length + 4)
        var end = IntArray(s.length + 4)
        var n = 0
        var i = 0
        while (i < s.length) {
            var j = i + Character.charCount(s.codePointAt(i))
            // The accents on a character go with it, so a match ends past them.
            while (j < s.length && isMark(s.codePointAt(j))) j += Character.charCount(s.codePointAt(j))
            val nfd = Normalizer.normalize(s.substring(i, j), Normalizer.Form.NFD)
            val bare = StringBuilder()
            var k = 0
            while (k < nfd.length) {
                val cp = nfd.codePointAt(k)
                if (!isMark(cp)) bare.appendCodePoint(cp)
                k += Character.charCount(cp)
            }
            for (c in bare.toString().lowercase(Locale.ROOT)) {
                if (n == start.size) {
                    start = start.copyOf(n * 2)
                    end = end.copyOf(n * 2)
                }
                key.append(c)
                start[n] = i
                end[n] = j
                n++
            }
            i = j
        }
        return Keyed(key.toString(), start, end)
    }

    /** Where [query] is in [text] (UTF-16, `start until end`), ignoring
     *  case, accents and quote style. Matches don't overlap. */
    fun ranges(query: String, text: String): List<IntRange> {
        val q = fold(query)
        if (q.isEmpty() || text.isEmpty()) return emptyList()
        val needle = keyed(q).key
        if (needle.isEmpty()) return emptyList()
        val t = keyed(fold(text))
        val out = ArrayList<IntRange>()
        var from = 0
        while (from < t.key.length) {
            val at = t.key.indexOf(needle, from)
            if (at < 0) break
            val last = at + needle.length - 1
            out.add(t.start[at] until t.end[last])
            from = last + 1
        }
        return out
    }
}
