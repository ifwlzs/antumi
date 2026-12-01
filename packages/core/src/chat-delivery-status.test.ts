import { describe, expect, it } from 'vitest'
import { canRestoreChatQueueEntry, chatDeliveryStatus, chatSendAttempt } from './chat-delivery-status'
import type { ChatRecord } from './chat-driver'

describe('chat delivery status', () => {
  it('allows a clearly rejected attempt to become confirmed after retry', () => {
    const records: ChatRecord[] = [
      { dir: 'out', at: 1, frame: {}, ref: 'retry' },
      { dir: 'undelivered', at: 2, ref: 'retry' },
      { dir: 'out', at: 3, frame: {}, ref: 'retry' },
      { dir: 'receipt', at: 4, ref: 'retry' }
    ]
    expect(chatDeliveryStatus(records.slice(0, 2), 'retry')).toBe('undelivered')
    expect(chatDeliveryStatus(records.slice(0, 3), 'retry')).toBe('uncertain')
    expect(chatDeliveryStatus(records, 'retry')).toBe('submitted')
  })

  it('keeps a confirmation despite a late failure marker until a new attempt begins', () => {
    const records: ChatRecord[] = [
      { dir: 'out', at: 1, frame: {}, ref: 'once' },
      { dir: 'receipt', at: 2, ref: 'once' },
      { dir: 'undelivered', at: 3, ref: 'once' },
      { dir: 'out', at: 4, frame: {}, ref: 'once' },
      { dir: 'undelivered', at: 5, ref: 'other' }
    ]
    expect(chatDeliveryStatus(records.slice(0, 3), 'once')).toBe('submitted')
    expect(chatDeliveryStatus(records, 'once')).toBe('uncertain')
    expect(chatDeliveryStatus(records, 'other')).toBe('undelivered')
    expect(chatDeliveryStatus(records, 'missing')).toBeNull()
  })
})

it('replays pre-existing pipe receipts and only a matching Codex reply settles the steer', () => {
  const ref = 'steered'
  const attempt = 'attempt'
  const out = { dir: 'out', at: 1, ref, deliveryAttempt: attempt, frame: { method: 'turn/steer', id: 'antumi-steer-1' } } as const
  const receipt = { dir: 'receipt', at: 2, ref } as const
  const unrelated = { dir: 'in', at: 3, frame: { id: 'other', error: { code: -32000 } } } as const
  const refused = { dir: 'in', at: 4, frame: { id: 'antumi-steer-1', error: { code: -32000 } } } as const
  const taken = { dir: 'in', at: 4, frame: { id: 'antumi-steer-1', result: { turnId: 'turn-1' } } } as const
  expect(chatDeliveryStatus([out, receipt, unrelated], ref)).toBe('uncertain')
  expect(canRestoreChatQueueEntry([out, receipt, unrelated], ref)).toBe(false)
  expect(chatDeliveryStatus([out, receipt, refused, receipt], ref)).toBe('undelivered')
  expect(canRestoreChatQueueEntry([out, receipt, refused], ref)).toBe(true)
  expect(chatSendAttempt([out, receipt, refused], ref, attempt)).toBe('queued')
  expect(chatSendAttempt([{ ...out, strict: true }, receipt, refused], ref, attempt)).toBe('undelivered')
  expect(chatDeliveryStatus([out, receipt, taken, refused], ref)).toBe('submitted')
  const retry = { ...out, frame: { method: 'turn/start', id: 'antumi-turn-2' } }
  expect(chatDeliveryStatus([out, receipt, refused, retry], ref)).toBe('uncertain')
  expect(chatSendAttempt([out, receipt, refused, retry, receipt], ref, attempt)).toBe('submitted')
})
