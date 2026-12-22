/**
 * A minimal, dependency-free ZIP writer/reader (mission part 2, dev.11).
 *
 * The panel's standalone bundle has NO zip library, so the backup system
 * ships its own: STORE + DEFLATE (node:zlib deflateRaw) members, a
 * table-based CRC-32, and a central-directory reader. This is enough for
 * the backup format (JSONL payloads + media files) — everything stays
 * inside the Node standard library, on every platform the panel runs on.
 *
 * Path-traversal safety: entries are created only through addFile(name,
 * …) with safe names (the backup system validates every name with
 * isSafeEntry before reading); the reader NEVER extracts to disk — it
 * returns buffers and the restore layer decides what to do with them.
 */

import { deflateRawSync, inflateRawSync } from 'zlib'

// ── CRC-32 (IEEE 802.3 reflected polynomial) ────────────────────────────────
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

export function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export interface ZipEntryInput {
  /** entry name — forward slashes, safe charset only (validated) */
  name: string
  data: Buffer
  /** deflate (default) or store */
  compress?: boolean
}

interface ZipCentralRecord {
  name: string
  method: number
  crc: number
  compSize: number
  size: number
  offset: number
}

const DOS_TIME = (d: Date): number =>
  ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff
const DOS_DATE = (d: Date): number =>
  (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff

/** Every entry name must be relative, slash-separated, no .., no drive
 *  letters, no absolute paths — the path-traversal guard for BOTH sides. */
export function isSafeEntryName(name: string): boolean {
  if (!name || name.length > 260) return false
  if (/^[a-zA-Z]:/.test(name)) return false
  if (name.startsWith('/') || name.startsWith('\\')) return false
  if (name.includes('..')) return false
  if (name.includes('\0')) return false
  if (/[\\]/.test(name)) return false // windows separators are not used
  if (!/^[\x20-\x7e\u00a0-\uffff]+$/.test(name)) return false // printable
  return true
}

/** Build a ZIP archive from the given entries. Returns the zip bytes. */
export function zipWrite(entries: ZipEntryInput[]): Buffer {
  const chunks: Buffer[] = []
  const central: ZipCentralRecord[] = []
  const now = new Date()

  for (const e of entries) {
    if (!isSafeEntryName(e.name)) {
      throw new Error(`unsafe zip entry name: ${e.name}`)
    }
    const nameBuf = Buffer.from(e.name, 'utf8')
    const crc = crc32(e.data) >>> 0
    let method = 8
    let out = e.data
    if (e.compress === false) {
      method = 0
    } else {
      const def = deflateRawSync(e.data, { level: 6 })
      // smaller is better, but for already-compressed payloads store wins
      out = def.length < e.data.length ? def : e.data
      if (out === e.data) method = 0
    }
    const offset = chunks.reduce((a, c) => a + c.length, 0)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0) // local file header signature
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // flags: UTF-8 names
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(DOS_TIME(now), 10)
    local.writeUInt16LE(DOS_DATE(now), 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(out.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBuf, out)

    central.push({
      name: e.name, method, crc,
      compSize: out.length, size: e.data.length, offset,
    })
  }

  const cdStart = chunks.reduce((a, c) => a + c.length, 0)
  for (const c of central) {
    const nameBuf = Buffer.from(c.name, 'utf8')
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(0x031e, 4) // made by unix (3) + zip 30
    cd.writeUInt16LE(20, 6) // version needed
    cd.writeUInt16LE(0x0800, 8) // UTF-8 names
    cd.writeUInt16LE(c.method, 10)
    cd.writeUInt16LE(DOS_TIME(now), 12)
    cd.writeUInt16LE(DOS_DATE(now), 14)
    cd.writeUInt32LE(c.crc, 16)
    cd.writeUInt32LE(c.compSize, 20)
    cd.writeUInt32LE(c.size, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(c.offset, 42)
    chunks.push(cd, nameBuf)
  }
  const cdEnd = chunks.reduce((a, c) => a + c.length, 0)

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(central.length, 8)
  eocd.writeUInt16LE(central.length, 10)
  eocd.writeUInt32LE(cdEnd - cdStart, 12)
  eocd.writeUInt32LE(cdStart, 16)
  eocd.writeUInt16LE(0, 20)
  chunks.push(eocd)

  return Buffer.concat(chunks)
}

export interface ZipEntry {
  name: string
  data: Buffer
}

/** Read every entry of a ZIP archive (with the path-traversal guard). */
export function zipRead(zip: Buffer): ZipEntry[] {
  // locate the End Of Central Directory (scan backwards — the EOCD is at
  // most 65_557 + 22 bytes from the end)
  const min = Math.max(0, zip.length - (65535 + 22))
  let eocd = -1
  for (let i = zip.length - 22; i >= min; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('bad zip: end of central directory not found')
  const count = zip.readUInt16LE(eocd + 10)
  let ptr = zip.readUInt32LE(eocd + 16)

  const out: ZipEntry[] = []
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(ptr) !== 0x02014b50) throw new Error('bad zip: central directory entry')
    const method = zip.readUInt16LE(ptr + 10)
    const crc = zip.readUInt32LE(ptr + 16)
    const compSize = zip.readUInt32LE(ptr + 20)
    const size = zip.readUInt32LE(ptr + 24)
    const nameLen = zip.readUInt16LE(ptr + 28)
    const extraLen = zip.readUInt16LE(ptr + 30)
    const commentLen = zip.readUInt16LE(ptr + 32)
    const offset = zip.readUInt32LE(ptr + 42)
    const name = zip.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8')
    ptr += 46 + nameLen + extraLen + commentLen

    if (!isSafeEntryName(name)) throw new Error(`unsafe zip entry name: ${name}`)
    // local header
    if (zip.readUInt32LE(offset) !== 0x04034b50) throw new Error('bad zip: local header')
    const lNameLen = zip.readUInt16LE(offset + 26)
    const lExtraLen = zip.readUInt16LE(offset + 28)
    const dataStart = offset + 30 + lNameLen + lExtraLen
    const comp = zip.slice(dataStart, dataStart + compSize)
    const data = method === 8 ? inflateRawSync(comp) : Buffer.from(comp)
    if (data.length !== size) throw new Error(`bad zip: size mismatch for ${name}`)
    // checksum verification — every member is validated on read
    if ((crc32(data) >>> 0) !== crc) throw new Error(`bad zip: CRC mismatch for ${name}`)
    out.push({ name, data })
  }
  return out
}
