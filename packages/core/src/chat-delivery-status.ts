import { z } from 'zod'
import type { ChatRecord } from './chat-driver'

const SteerRequest = z.object({ method: z.literal('turn/steer'), id: z.string().regex(/^antumi-steer-\d+$/) })
const SteerReply = z.object({
  id: z.string(), method: z.undefined().optional(),
  error: z.object({ code: z.number().optional(), message: z.string().optional() }).optional(),
  result: z.unknown().optional()
})

export function codexSteerRequestId(frame: unknown): string | undefined {
  return SteerRequest.safeParse(frame).data?.id
}

// An absent receipt is uncertain, including logs written before receipts were kept.
export function chatDeliveryStatus(records: readonly ChatRecord[], ref: string): 'submitted' | 'uncertain' | 'undelivered' | null {
  return deliveryEvidence(records, ref).status
}

function deliveryEvidence(records: readonly ChatRecord[], ref: string) {
  let status: ReturnType<typeof chatDeliveryStatus> = null
  let steer: string | undefined
  let answered = false
  let requeued = false
  let strict = false
  for (const record of records) {
    if (record.dir === 'out' && record.ref === ref) {
      steer = codexSteerRequestId(record.frame)
      strict = record.strict === true
      answered = requeued = false
      status = 'uncertain'
    } else if (record.dir === 'in' && steer && !answered) {
      const reply = SteerReply.safeParse(record.frame).data
      if (reply?.id === steer && (reply.error || reply.result !== undefined)) {
        answered = true
        status = reply.error ? 'undelivered' : 'submitted'
        requeued = !!reply.error && !strict
      }
    } else if (record.dir === 'receipt' && record.ref === ref && !steer) status = 'submitted'
    // A late error cannot undo this attempt's confirmation. A later out starts a new attempt.
    else if (record.dir === 'undelivered' && record.ref === ref && status !== 'submitted') status = 'undelivered'
  }
  return { status, requeued }
}

export function canRestoreChatQueueEntry(records: readonly ChatRecord[], ref: string): boolean {
  const { status, requeued } = deliveryEvidence(records, ref)
  return status === null || requeued
}

export function chatSendAttempt(records: readonly ChatRecord[], ref: string, attempt: string): ReturnType<typeof chatDeliveryStatus> | 'queued' {
  const start = records.findLastIndex((record) => (record.dir === 'out' || (record.dir === 'queue' && record.deliveryAttempt !== undefined)) && record.ref === ref)
  const record = records[start]
  if (!record) return null
  if ((record.dir !== 'out' && record.dir !== 'queue') || record.deliveryAttempt !== attempt) return 'uncertain'
  // A queued send was accepted even if the queue subsequently moved or was withdrawn.
  if (record.dir === 'queue') return 'queued'
  const evidence = deliveryEvidence(records.slice(start), ref)
  return evidence.requeued ? 'queued' : evidence.status
}
