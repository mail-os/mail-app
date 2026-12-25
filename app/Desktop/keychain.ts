import { execFileSync } from 'node:child_process'
import process from 'node:process'
import { isSealed, openSealedWithContext, sealWithContext } from '@stacksjs/security'

const KEYCHAIN_SERVICE = 'org.mailos.mail.desktop'
const FALLBACK_KEY = 'mail-desktop-local-fallback-v1'

export function isMacosKeychainAvailable(): boolean {
  return process.platform === 'darwin' && process.env.MAIL_DISABLE_KEYCHAIN !== '1'
}

export function saveSecret(accountKey: string, secret: string): { storage: 'keychain' | 'sealed', sealed?: string } {
  const key = accountKey.trim()
  if (!key || !secret)
    return { storage: 'sealed', sealed: '' }

  if (isMacosKeychainAvailable()) {
    try {
      execFileSync('/usr/bin/security', [
        'add-generic-password',
        '-U',
        '-s',
        KEYCHAIN_SERVICE,
        '-a',
        key,
        '-w',
        secret,
      ], { stdio: 'ignore' })
      return { storage: 'keychain' }
    }
    catch {}
  }

  return {
    storage: 'sealed',
    sealed: sealWithContext(secret, `mail-desktop:${key}`, process.env.APP_KEY || FALLBACK_KEY),
  }
}

export function readSecret(accountKey: string, fallbackStored?: string): string {
  const key = accountKey.trim()
  if (key && isMacosKeychainAvailable()) {
    try {
      const out = execFileSync('/usr/bin/security', [
        'find-generic-password',
        '-s',
        KEYCHAIN_SERVICE,
        '-a',
        key,
        '-w',
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      const trimmed = out.replace(/\r?\n$/, '')
      if (trimmed.length > 0)
        return trimmed
    }
    catch {}
  }

  if (!fallbackStored)
    return ''
  if (isSealed(fallbackStored)) {
    try {
      return openSealedWithContext(fallbackStored, `mail-desktop:${key}`, process.env.APP_KEY || FALLBACK_KEY)
    }
    catch {
      return ''
    }
  }
  return fallbackStored
}

export function deleteSecret(accountKey: string): void {
  const key = accountKey.trim()
  if (!key || !isMacosKeychainAvailable())
    return
  try {
    execFileSync('/usr/bin/security', [
      'delete-generic-password',
      '-s',
      KEYCHAIN_SERVICE,
      '-a',
      key,
    ], { stdio: 'ignore' })
  }
  catch {}
}
