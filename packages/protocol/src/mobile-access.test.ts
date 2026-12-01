import { describe, expect, it } from 'vitest'
import { MOBILE_METHODS, MOBILE_NOTIFICATIONS, mobileMayCall } from './mobile-access'
import { decodeChatLink, decodePairingCode, encodeChatLink, encodePairingCode, MOBILE_PROTOCOL_VERSION, MobileBridgeAddress, MobileExtraHost } from './mobile'
import { isRpcMethod, isRpcNotificationName, rpcSchemas, type RpcMethod } from './rpc'

describe('the phone allowlist', () => {
  it('names only methods and notifications that exist', () => {
    for (const method of Object.keys(MOBILE_METHODS)) expect(isRpcMethod(method), method).toBe(true)
    for (const name of MOBILE_NOTIFICATIONS) expect(isRpcNotificationName(name), name).toBe(true)
  })

  it('allows scoped file searches only on an operating phone', () => {
    const name = 'conversations.searchProjectFiles'
    expect(isRpcMethod(name)).toBe(true)
    if (!isRpcMethod(name)) throw new Error('missing scoped file search')
    expect(mobileMayCall(name, 'operate')).toBe(true)
    expect(mobileMayCall(name, 'view')).toBe(false)
    expect(mobileMayCall('projects.searchFiles', 'operate')).toBe(false)
    const id = '21d98f36-e912-44ca-b990-bbac0f48895b'
    const parse = (params: unknown) => rpcSchemas[name].params.safeParse(params).success
    expect(parse({ scope: { kind: 'new', projectPaths: ['/work'] }, query: '' })).toBe(true)
    expect(parse({ scope: { kind: 'conversation', id }, query: 'readme' })).toBe(true)
    expect(parse({ scope: { kind: 'new', projectPaths: [] }, query: '' })).toBe(false)
    expect(parse({ scope: { kind: 'conversation', id, projectPaths: ['/outside'] }, query: '' })).toBe(false)
    expect(parse({ scope: { kind: 'conversation', id }, roots: ['/outside'], query: '' })).toBe(false)
  })

  it('keeps WeChat settings and pairing notifications off the phone gateway', () => {
    const methods = Object.keys(rpcSchemas).filter((method): method is RpcMethod => isRpcMethod(method) && method.startsWith('wechatRemote.'))
    expect(methods).toContain('wechatRemote.confirmPairing')
    for (const method of methods) expect(mobileMayCall(method, 'operate')).toBe(false)
    expect(MOBILE_NOTIFICATIONS.has('wechatRemote.changed')).toBe(false)
  })

  it('lets a viewing phone read and nothing more, and keeps settings and terminals off every phone', () => {
    expect(mobileMayCall('conversations.list', 'view')).toBe(true)
    expect(mobileMayCall('conversations.send', 'view')).toBe(false)
    expect(mobileMayCall('conversations.send', 'operate')).toBe(true)
    expect(mobileMayCall('conversations.recoverFirstSend', 'view')).toBe(false)
    expect(mobileMayCall('conversations.recoverFirstSend', 'operate')).toBe(true)
    expect(mobileMayCall('tasks.create', 'view')).toBe(false)
    expect(mobileMayCall('tasks.create', 'operate')).toBe(true)
    expect(mobileMayCall('tasks.resumeChat', 'view')).toBe(false)
    expect(mobileMayCall('tasks.resumeChat', 'operate')).toBe(true)
    expect(mobileMayCall('conversations.handoff', 'view')).toBe(false)
    expect(mobileMayCall('conversations.handoff', 'operate')).toBe(true)
    expect(mobileMayCall('conversations.translate', 'view')).toBe(false)
    expect(mobileMayCall('conversations.translate', 'operate')).toBe(true)
    for (const method of ['conversations.setArchived', 'conversations.delete'] as const) {
      expect(mobileMayCall(method, 'view'), method).toBe(false)
      expect(mobileMayCall(method, 'operate'), method).toBe(true)
    }
    for (const method of ['terminals.open', 'files.read', 'git.execute', 'mobile.revoke', 'accounts.list', 'tasks.delete', 'modelProviders.previewCcSwitch', 'modelProviders.importCcSwitch'] as const) {
      expect(mobileMayCall(method, 'operate'), method).toBe(false)
    }
  })
})

describe('pairing codes', () => {
  it('round-trips, and refuses another version or anything else', () => {
    const code = { v: MOBILE_PROTOCOL_VERSION, name: 'Studio', key: 'abc', pairing: 'p1', psk: 'def', port: 7820, hosts: ['192.168.1.2', 'studio.tail1234.ts.net'] }
    expect(decodePairingCode(encodePairingCode(code))).toEqual(code)
    expect(decodePairingCode(encodePairingCode({ ...code, v: MOBILE_PROTOCOL_VERSION + 1 }))).toBeNull()
    expect(decodePairingCode('https://example.com')).toBeNull()
    expect(decodePairingCode('antumi://pair?p=%%%')).toBeNull()
    const bridged = { ...code, bridges: ['ws://8.8.8.8:7830/v1/phone/AAAAAAAAAAAAAAAAAAAAAA'] }
    expect(decodePairingCode(encodePairingCode(bridged))).toEqual(bridged)
  })

  it('round-trips a chat link, and refuses anything else', () => {
    const link = { computer: 'Ab-_09', conversation: '11111111-1111-4111-8111-111111111111' }
    expect(decodeChatLink(encodeChatLink(link))).toEqual(link)
    expect(decodeChatLink('antumi://chat?c=Ab')).toBeNull()
    expect(decodeChatLink('antumi://chat?c=Ab&id=%%')).toBeNull()
    expect(decodeChatLink(encodePairingCode({ v: MOBILE_PROTOCOL_VERSION, name: 'S', key: 'k', pairing: 'p', psk: 'x', port: 1, hosts: [] }))).toBeNull()
  })

  it('takes a bridge as a host, with a port when not the default, and nothing more', () => {
    for (const address of ['8.159.153.95', 'relay.example.com:443', 'my-box:7830']) expect(MobileBridgeAddress.safeParse(address).success, address).toBe(true)
    for (const address of ['ws://8.8.8.8', '8.8.8.8:99999', 'fd00::2', 'host:', '']) expect(MobileBridgeAddress.safeParse(address).success, address).toBe(false)
  })
})

describe('the user\'s own addresses', () => {
  it('takes a host name or an IP, and not a port, a scheme or a path', () => {
    for (const host of ['10.77.0.2', 'relay.example.com', 'my-box', 'fd00::2', '::ffff:10.0.0.1', ' 8.159.153.95 ']) expect(MobileExtraHost.safeParse(host).success, host).toBe(true)
    for (const host of ['10.77.0.2:7820', 'host:7820', 'http://relay.example.com', 'relay.example.com/x', '-bad.com', '', 'a b']) expect(MobileExtraHost.safeParse(host).success, host).toBe(false)
    expect(MobileExtraHost.parse(' 8.159.153.95 ')).toBe('8.159.153.95')
  })
})
