/**
 * Backup encryption (mission part 2 §2.9, dev.11) — AES-256-GCM with a
 * scrypt-derived key from a user password. Standard library only.
 *
 * File layout (MEDPADENC1):
 *   bytes 0..9   magic "MEDPADENC1"
 *   bytes 10..25 salt (16)
 *   bytes 26..37 iv (12)
 *   bytes 38..53 GCM tag (16)
 *   bytes 54..   ciphertext (the ZIP payload)
 *
 * The password NEVER lands on disk; the plaintext ZIP only exists in
 * memory during create/restore. Wrong password → GCM auth failure →
 * the honest «رمز بکاپ درست نیست» error.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto'

const MAGIC = 'MEDPADENC1'
const SALT_LEN = 16
const IV_LEN = 12
const TAG_LEN = 16
const KEY_LEN = 32

export function isEncryptedBackup(buf: Buffer): boolean {
  return buf.length > 54 && buf.slice(0, 10).toString('utf8') === MAGIC
}

export function encryptBackup(zip: Buffer, password: string): Buffer {
  if (!password || password.length < 6) {
    throw new Error('رمز بکاپ باید حداقل ۶ نویسه باشد')
  }
  const salt = randomBytes(SALT_LEN)
  const iv = randomBytes(IV_LEN)
  const key = scryptSync(password, salt, KEY_LEN, { N: 16384, r: 8, p: 1 })
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(zip), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([Buffer.from(MAGIC, 'utf8'), salt, iv, tag, enc])
}

export function decryptBackup(file: Buffer, password: string): Buffer {
  if (!isEncryptedBackup(file)) {
    throw new Error('این فایل بکاپ رمزنگاری‌شده نیست')
  }
  const salt = file.slice(10, 10 + SALT_LEN)
  const iv = file.slice(10 + SALT_LEN, 10 + SALT_LEN + IV_LEN)
  const tag = file.slice(10 + SALT_LEN + IV_LEN, 10 + SALT_LEN + IV_LEN + TAG_LEN)
  const enc = file.slice(10 + SALT_LEN + IV_LEN + TAG_LEN)
  const key = scryptSync(password, salt, KEY_LEN, { N: 16384, r: 8, p: 1 })
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(enc), decipher.final()])
  } catch {
    throw new Error('بازگشایی بکاپ ناموفق بود — رمز درست نیست یا فایل تغییر کرده است')
  }
}
