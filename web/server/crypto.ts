import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'

const source = process.env.MASTER_KEY || 'development-only-life798-master-key'
const key = createHash('sha256').update(source).digest()

export function encrypt(value: string | null | undefined) {
  if (!value) return ''
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.')
}

export function decrypt(value: string | null | undefined) {
  if (!value) return ''
  const [version, iv, tag, payload] = value.split('.')
  if (version !== 'v1' || !iv || !tag || !payload) return ''
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'))
  decipher.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([decipher.update(Buffer.from(payload, 'base64url')), decipher.final()]).toString('utf8')
}

export function safeEqual(a: string, b: string) {
  const x = createHash('sha256').update(a).digest()
  const y = createHash('sha256').update(b).digest()
  return timingSafeEqual(x, y)
}

export function hashAccessCode(value: string) {
  const salt = randomBytes(16)
  const digest = scryptSync(value.normalize('NFKC'), salt, 32)
  return `s1.${salt.toString('base64url')}.${digest.toString('base64url')}`
}

export function verifyAccessCode(value: string, encoded: string) {
  const parts = encoded.split('.')
  const validEncoding = parts.length === 3 && parts[0] === 's1'
  let salt = Buffer.alloc(16)
  let expected = Buffer.alloc(32)
  try {
    if (validEncoding) {
      salt = Buffer.from(parts[1], 'base64url')
      expected = Buffer.from(parts[2], 'base64url')
    }
  } catch { /* Run the same derivation for malformed or missing hashes. */ }
  if (salt.length !== 16) salt = Buffer.alloc(16)
  if (expected.length !== 32) expected = Buffer.alloc(32)
  const actual = scryptSync(value.normalize('NFKC'), salt, 32)
  return validEncoding && timingSafeEqual(actual, expected)
}

export function sessionTokenHash(token: string) {
  return createHmac('sha256', key).update(`session\0${token}`).digest('hex')
}

export function credentialGeneration(role: 'user' | 'admin', material: string) {
  return createHmac('sha256', key).update(`credential\0${role}\0${material}`).digest('hex')
}

export const newToken = () => randomUUID() + randomBytes(24).toString('base64url')
