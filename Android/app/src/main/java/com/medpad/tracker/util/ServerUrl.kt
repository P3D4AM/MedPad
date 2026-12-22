package com.medpad.tracker.util

/**
 * Mission 12 / item 4 (Nov 2026) — server-address normalization.
 *
 * v1.9.16-dev.11 (mission part 6 — HTTPS/subdomain): the scheme default
 * is now CONTEXT-AWARE and the login/change-server flows gained a
 * one-shot opposite-scheme retry:
 *
 *  - a bare PUBLIC DOMAIN (medpad.example.com) now defaults to `https://`
 *    (the LAN-first default stays for IP literals, single-label local
 *    names, dot-local/internal hosts and loopback — see isPublicDomain);
 *  - when the user did NOT write an explicit scheme and the guessed
 *    scheme cannot even CONNECT (IOException — not an HTTP error, which
 *    means the server answered), the login / change-server flows retry
 *    ONCE with the flipped scheme (ServerUrl.flipScheme) and save the one
 *    that actually answered — a honest, single retry, never a silent
 *    guess-loop;
 *  - an explicitly typed scheme is NEVER flipped or rewritten.
 */
object ServerUrl {

    /** The default scheme for a bare LAN/local host (see P09). */
    const val DEFAULT_SCHEME = "http://"

    /** The default scheme for a bare PUBLIC domain (dev.11 mission part 6). */
    const val PUBLIC_DEFAULT_SCHEME = "https://"

    /**
     * Normalize a user-entered server address. Returns the normalized URL,
     * or null when no usable address can be derived (empty input, no host,
     * or an unsupported non-http(s) scheme).
     */
    fun normalize(input: String): String? {
        var s = input
            .replace("\u200b", "")  // zero-width space
            .replace("\u200c", "")  // ZWNJ (نیم‌فاصله)
            .replace("\u200e", "")  // LRM
            .replace("\u200f", "")  // RLM
            .replace("\ufeff", "")  // BOM
            .trim()
        if (s.isEmpty()) return null

        // collapse repeated scheme prefixes; the FIRST scheme seen is the
        // user's deliberate choice and wins over any stray pasted one
        var scheme: String? = null
        while (true) {
            val lower = s.lowercase()
            val found = when {
                lower.startsWith("http://") -> "http"
                lower.startsWith("https://") -> "https"
                else -> null
            } ?: break
            if (scheme == null) scheme = found
            s = s.substring(if (found == "http") 7 else 8).trimStart()
        }

        // a remaining `xxx://` prefix is an unsupported scheme — reject
        if (scheme == null && s.contains("://")) {
            val head = s.substringBefore("://")
            if (head.isNotEmpty() && head.matches(Regex("^[a-zA-Z][a-zA-Z0-9+.\\-]*$"))) {
                return null
            }
        }
        if (s.isEmpty()) return null

        // v1.9.16-dev.11 — the bare-host default is context-aware:
        // a PUBLIC domain upgrades to https://, everything LAN-ish stays
        // on http:// (IP literals, single-label names, dot-local/internal,
        // loopback). An explicit scheme is always preserved verbatim.
        val bareHost = s.substringBefore('/').let {
            if (it.startsWith("[")) it.substringBefore(']') + "]"
            else it.substringBefore(':')
        }
        val inferred = if (isPublicDomain(bareHost)) PUBLIC_DEFAULT_SCHEME else DEFAULT_SCHEME
        val withScheme = if (scheme != null) "$scheme://$s" else inferred + s

        // host sanity — NetSecurity.hostOf handles IPv6 brackets and ports
        val host = NetSecurity.hostOf(withScheme)
        if (host.isEmpty()) return null

        return withScheme.trimEnd('/')
    }

    /**
     * v1.9.16-dev.11 (mission part 6) — True when [host] looks like a
     * PUBLIC domain, i.e. the address of a server on the open internet
     * (a subdomain the owner fronts with HTTPS). Everything LOCAL stays
     * false so the LAN-first http:// default and the P09 cleartext rules
     * keep applying unchanged:
     *
     *  - IP literals (IPv4 dotted-quad and bracketed IPv6) → false;
     *  - loopback / localhost → false;
     *  - single-label names (`myserver`) → false;
     *  - dot-local / dot-internal / dot-lan / dot-home / dot-arpa → false;
     *  - anything with a dot that is NOT an IP and has a plausible TLD
     *    (last label ≥ 2 alphabetic chars) → true (e.g. medpad.example.com,
     *    panel.my-clinic.ir — including with a port/path).
     */
    fun isPublicDomain(host: String): Boolean {
        val h = host.trim().lowercase()
        if (h.isEmpty()) return false
        val noBrackets = h.removeSurrounding("[", "]")
        // IPv6 literal (contains ':' beyond nothing else) → local
        if (noBrackets.contains(':')) return false
        // IPv4 dotted-quad → local
        if (Regex("^\\d{1,3}(\\.\\d{1,3}){3}$").matches(noBrackets)) return false
        // single-label and known-local names → local
        if (!noBrackets.contains('.')) return false
        if (noBrackets == "localhost") return false
        if (noBrackets.endsWith(".local") || noBrackets.endsWith(".internal") ||
            noBrackets.endsWith(".lan") || noBrackets.endsWith(".home") ||
            noBrackets.endsWith(".arpa") || noBrackets.endsWith(".localdomain")
        ) return false
        // a dotted name with a plausible TLD → public
        val labels = noBrackets.split('.').filter { it.isNotEmpty() }
        val tld = labels.lastOrNull() ?: return false
        return tld.length >= 2 && tld.all { it.isLetter() }
    }

    /**
     * True when [input] carried an EXPLICIT http:// or https:// scheme the
     * user actually typed (used to decide whether the one-shot opposite-
     * scheme retry is allowed — an explicit scheme is never flipped).
     */
    fun explicitScheme(input: String): Boolean {
        val s = input.trim().lowercase()
        return s.startsWith("http://") || s.startsWith("https://")
    }

    /**
     * Swap http↔https in a normalized URL — the ONE opposite-scheme retry
     * the login / change-server flows may do when the user typed NO scheme
     * and the guessed scheme cannot connect (IOException, not an HTTP
     * answer). Returns null for anything else.
     */
    fun flipScheme(url: String): String? {
        val s = url.trim()
        return when {
            s.startsWith("http://") -> "https://" + s.substring(7)
            s.startsWith("https://") -> "http://" + s.substring(8)
            else -> null
        }
    }

    /** True when [input] carries an explicit http:// or https:// scheme —
     *  used to pick the honest error message after a null normalize(). */
    fun hasUnsupportedScheme(input: String): Boolean {
        val s = input.trim()
        val idx = s.indexOf("://")
        if (idx <= 0) return false
        val head = s.substring(0, idx)
        if (!head.matches(Regex("^[a-zA-Z][a-zA-Z0-9+.\\-]*$"))) return false
        return !head.equals("http", ignoreCase = true) && !head.equals("https", ignoreCase = true)
    }
}
