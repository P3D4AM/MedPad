package com.medpad.tracker.util

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * ServerUrlTest — mission 12 / item 4 contract, UPDATED for
 * v1.9.16-dev.11 (mission part 6 — HTTPS/subdomain):
 *
 *   - a bare LAN host/IP keeps the default http:// prefix (LAN-first, P09)
 *   - NEW: a bare PUBLIC DOMAIN now defaults to https:// (see
 *     isPublicDomain — subdomains the owner fronts with HTTPS)
 *   - an explicit https:// or http:// survives untouched (never flipped)
 *   - a doubled scheme prefix collapses (http://http://host)
 *   - pasted bidi/zero-width characters disappear
 *   - unsupported schemes (ftp://) and empty hosts are honest failures
 *   - the scheme is case-normalized; trailing slashes are dropped
 *   - NEW: flipScheme (the one-shot opposite-scheme retry helper) and
 *     explicitScheme (its eligibility gate) round-trip correctly
 *
 * NOTE (Task 84, honest record): this suite is committed source-side but
 * was NOT executed in the sandbox (no JDK/Gradle/Android SDK there). The
 * owner runs it with `./gradlew test` (see Android/ANDROID-SIGNING.md).
 */
class ServerUrlTest {

    // ── bare LAN host / IP keeps the default http:// scheme ─────────
    @Test fun bareIpWithPort() {
        assertEquals("http://192.168.1.10:3000", ServerUrl.normalize("192.168.1.10:3000"))
    }

    @Test fun bareHostWithPortAndPath() {
        assertEquals("http://medpad-pc:3000/panel", ServerUrl.normalize("medpad-pc:3000/panel"))
    }

    @Test fun bareIpv6Literal() {
        assertEquals("http://[fd00::1]:3000", ServerUrl.normalize("[fd00::1]:3000"))
    }

    @Test fun bareLocalSuffixesStayHttp() {
        assertEquals("http://nas.local:4310", ServerUrl.normalize("nas.local:4310"))
        assertEquals("http://panel.internal", ServerUrl.normalize("panel.internal"))
        assertEquals("http://office.lan", ServerUrl.normalize("office.lan"))
    }

    // ── NEW (dev.11): a bare PUBLIC DOMAIN defaults to https:// ──────
    @Test fun barePublicDomainDefaultsToHttps() {
        assertEquals("https://panel.example.com", ServerUrl.normalize("panel.example.com"))
        assertEquals("https://medpad.my-clinic.ir", ServerUrl.normalize("medpad.my-clinic.ir"))
        assertEquals("https://panel.example.com:8443", ServerUrl.normalize("panel.example.com:8443"))
    }

    // ── explicit schemes survive ─────────────────────────────────────
    @Test fun httpKept() {
        assertEquals("http://192.168.1.10:3000", ServerUrl.normalize("http://192.168.1.10:3000"))
    }

    @Test fun httpsKept() {
        assertEquals("https://panel.example.com", ServerUrl.normalize("https://panel.example.com"))
    }

    @Test fun explicitHttpOnAPublicDomainStaysHttp() {
        // an explicitly typed scheme is FINAL — never auto-upgraded
        assertEquals("http://panel.example.com", ServerUrl.normalize("http://panel.example.com"))
    }

    @Test fun httpsWithPortAndPathKept() {
        assertEquals("https://host.example.com:8443/medpad", ServerUrl.normalize("https://host.example.com:8443/medpad"))
    }

    // ── doubled scheme prefixes collapse; the FIRST scheme wins ─────
    @Test fun doubledHttp() {
        assertEquals("http://192.168.1.10:3000", ServerUrl.normalize("http://http://192.168.1.10:3000"))
    }

    @Test fun doubledHttps() {
        assertEquals("https://panel.example.com", ServerUrl.normalize("https://https://panel.example.com"))
    }

    @Test fun mixedSchemeFirstWins() {
        // the user's FIRST typed scheme (https) is the deliberate one
        assertEquals("https://panel.example.com", ServerUrl.normalize("https://http://panel.example.com"))
    }

    // ── case + trailing slash + bidi junk ────────────────────────────
    @Test fun uppercaseSchemeLowercased() {
        assertEquals("http://192.168.1.10:3000", ServerUrl.normalize("HTTP://192.168.1.10:3000"))
    }

    @Test fun trailingSlashesDropped() {
        assertEquals("http://192.168.1.10:3000", ServerUrl.normalize("http://192.168.1.10:3000/"))
    }

    @Test fun pastedBidiAndZeroWidthStripped() {
        // RLM + ZWNJ around a pasted address (Persian chat apps do this)
        val input = "\u200fhttp://192.168.1.10:3000\u200e\u200b"
        assertEquals("http://192.168.1.10:3000", ServerUrl.normalize(input))
    }

    @Test fun pastedBidiAroundABarePublicDomain() {
        assertEquals("https://medpad.example.com", ServerUrl.normalize("\u200bmedpad.example.com\u200c"))
    }

    @Test fun whitespaceTrimmed() {
        assertEquals("http://192.168.1.10:3000", ServerUrl.normalize("   http://192.168.1.10:3000   "))
    }

    // ── honest failures ──────────────────────────────────────────────
    @Test fun emptyIsNull() {
        assertNull(ServerUrl.normalize(""))
        assertNull(ServerUrl.normalize("   "))
    }

    @Test fun schemeOnlyIsNull() {
        assertNull(ServerUrl.normalize("http://"))
        assertNull(ServerUrl.normalize("https://"))
    }

    @Test fun unsupportedSchemeIsNull() {
        assertNull(ServerUrl.normalize("ftp://medpad-pc:3000"))
        assertNull(ServerUrl.normalize("file:///srv/panel"))
    }

    @Test fun portOnlyIsNull() {
        // ":3000" → host is empty → honest failure
        assertNull(ServerUrl.normalize(":3000"))
    }

    // ── hasUnsupportedScheme (error-message picker) ──────────────────
    @Test fun unsupportedSchemeDetector() {
        assertTrue(ServerUrl.hasUnsupportedScheme("ftp://host"))
        assertTrue(ServerUrl.hasUnsupportedScheme("file:///x"))
        assertFalse(ServerUrl.hasUnsupportedScheme("http://host"))
        assertFalse(ServerUrl.hasUnsupportedScheme("https://host"))
        assertFalse(ServerUrl.hasUnsupportedScheme("192.168.1.10:3000"))
        assertFalse(ServerUrl.hasUnsupportedScheme("host.example.com"))
    }

    // ── isPublicDomain (dev.11) ─────────────────────────────────────
    @Test fun publicDomainsAreDetected() {
        assertTrue(ServerUrl.isPublicDomain("medpad.example.com"))
        assertTrue(ServerUrl.isPublicDomain("panel.my-clinic.ir"))
        assertTrue(ServerUrl.isPublicDomain("sub.domain.org"))
        assertTrue(ServerUrl.isPublicDomain("MedPad.Example.COM")) // case-insensitive
    }

    @Test fun ipLiteralsAreLocal() {
        assertFalse(ServerUrl.isPublicDomain("192.168.1.10"))
        assertFalse(ServerUrl.isPublicDomain("10.0.0.5"))
        assertFalse(ServerUrl.isPublicDomain("8.8.8.8")) // a bare IP never auto-upgrades
        assertFalse(ServerUrl.isPublicDomain("[::1]"))
        assertFalse(ServerUrl.isPublicDomain("[2001:db8::1]"))
    }

    @Test fun localNamesAreLocal() {
        assertFalse(ServerUrl.isPublicDomain("localhost"))
        assertFalse(ServerUrl.isPublicDomain("myserver")) // single label
        assertFalse(ServerUrl.isPublicDomain("nas.local"))
        assertFalse(ServerUrl.isPublicDomain("panel.internal"))
        assertFalse(ServerUrl.isPublicDomain("office.lan"))
        assertFalse(ServerUrl.isPublicDomain("box.home"))
    }

    // ── explicitScheme / flipScheme (dev.11 mission part 6) ─────────
    @Test fun explicitSchemeDetection() {
        assertTrue(ServerUrl.explicitScheme("http://host"))
        assertTrue(ServerUrl.explicitScheme("https://host"))
        assertFalse(ServerUrl.explicitScheme("host"))
        assertFalse(ServerUrl.explicitScheme("ftp://host"))
        assertFalse(ServerUrl.explicitScheme(""))
    }

    @Test fun flipSchemeSwapsOnce() {
        assertEquals("https://host:3000", ServerUrl.flipScheme("http://host:3000"))
        assertEquals("http://host", ServerUrl.flipScheme("https://host"))
        assertNull(ServerUrl.flipScheme("ftp://host"))
        assertNull(ServerUrl.flipScheme("host"))
    }

    // ── the saved-address round trip (item 3 + 4 together) ───────────
    @Test fun savedAddressRoundTrip() {
        // what the login screen saves must normalize to itself on the next
        // visit — the collapsed field never turns into a different URL
        val saved = ServerUrl.normalize("192.168.1.10:3000")!!
        assertEquals(saved, ServerUrl.normalize(saved))
        assertEquals("http://192.168.1.10:3000", saved)
    }

    @Test fun savedPublicDomainRoundTrip() {
        // dev.11: a public-domain address saved with https:// re-normalizes
        // to itself (explicit scheme — never re-flipped)
        val saved = ServerUrl.normalize("panel.example.com")!!
        assertEquals("https://panel.example.com", saved)
        assertEquals(saved, ServerUrl.normalize(saved))
    }
}
