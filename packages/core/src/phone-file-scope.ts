import path from 'node:path'
import { z } from 'zod'

export const PhoneFileOrigin = z.object({
  deviceId: z.string(), pairedAt: z.number(), ref: z.string(), workspace: z.string(),
  projects: z.array(z.object({ source: z.string(), checkout: z.string() }))
})
export type PhoneFileOrigin = z.infer<typeof PhoneFileOrigin>
export type PhoneFirstFile = Pick<PhoneFileOrigin, 'deviceId' | 'pairedAt' | 'ref'>

export function phoneFileSourceRoot(source: string, workspace: string, roots: readonly string[], first: { deviceId: string; pairedAt: number; ref?: string }, origin: PhoneFileOrigin | null): string | null {
  if (!path.isAbsolute(source)) return null
  const normalized = path.normalize(source)
  const root = roots.find((candidate) => path.normalize(candidate) === normalized)
  if (root) return root
  if (!origin || origin.workspace !== workspace || origin.ref !== first.ref ||
    origin.deviceId !== first.deviceId || origin.pairedAt !== first.pairedAt) return null
  return origin.projects.find((project) => path.normalize(project.source) === normalized && roots.includes(project.checkout))?.source ?? null
}
