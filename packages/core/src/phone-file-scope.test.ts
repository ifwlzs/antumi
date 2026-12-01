import { describe, expect, it } from 'vitest'
import { phoneFileSourceRoot, type PhoneFileOrigin } from './phone-file-scope'

describe('phone file source scope', () => {
  const first = { deviceId: 'phone', pairedAt: 1, ref: 'first' }
  const roots = ['/checkouts/task', '/projects/reference']
  const origin: PhoneFileOrigin = {
    ...first, workspace: roots[0]!,
    projects: [{ source: '/projects/current', checkout: roots[0]! }]
  }

  it('accepts an existing scope root without a creation receipt', () => {
    expect(phoneFileSourceRoot('/projects/reference', roots[0]!, roots, first, null)).toBe('/projects/reference')
  })

  it('denies an unrelated project regardless of a valid creation receipt', () => {
    expect(phoneFileSourceRoot('/projects/unrelated', roots[0]!, roots, first, origin)).toBeNull()
    expect(phoneFileSourceRoot('/projects/current', roots[0]!, roots, first, null)).toBeNull()
  })

  it('accepts an original project for its persisted first message and checkout', () => {
    expect(phoneFileSourceRoot('/projects/current', roots[0]!, roots, first, origin)).toBe('/projects/current')
  })

  it('denies the original project after a change of operation, pairing or checkout', () => {
    for (const operation of [{ ...first, ref: 'another' }, { ...first, deviceId: 'another' }, { ...first, pairedAt: 2 }]) {
      expect(phoneFileSourceRoot('/projects/current', roots[0]!, roots, operation, origin)).toBeNull()
    }
    expect(phoneFileSourceRoot('/projects/current', '/checkouts/other', roots, first, origin)).toBeNull()
    expect(phoneFileSourceRoot('/projects/current', roots[0]!, [roots[1]!], first, origin)).toBeNull()
  })
})
