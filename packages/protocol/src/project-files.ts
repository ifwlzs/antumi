import { z } from 'zod'

export const MAX_FILE_MATCHES = 50

// A file or folder in one of a conversation's projects, as the composer's @ menu offers it.
export const ProjectFileMatch = z.object({
  // Absolute.
  path: z.string(),
  // The project folder it was found under, and its path inside it.
  root: z.string(),
  relative: z.string(),
  kind: z.enum(['file', 'directory'])
})
export type ProjectFileMatch = z.infer<typeof ProjectFileMatch>

const FileIdentity = z.string().regex(/^[a-f0-9]{64}$/)
export const ScopedProjectFileMatch = ProjectFileMatch.extend({ identity: FileIdentity.optional() })
export type ScopedProjectFileMatch = z.infer<typeof ScopedProjectFileMatch>

export const ProjectFileTarget = z.strictObject({
  path: z.string().min(1).max(32768),
  relative: z.string().min(1).max(32768).nullable(),
  kind: ProjectFileMatch.shape.kind,
  identity: FileIdentity
})
export type ProjectFileTarget = z.infer<typeof ProjectFileTarget>

// The selections follow the file and directory references in message order.
export const ProjectFileVerification = z.strictObject({
  workspace: ProjectFileTarget.shape.path,
  selections: z.array(z.strictObject({
    identity: FileIdentity,
    // An absolute first-message reference can name a directory alias or the original project of a new worktree.
    source: ProjectFileTarget.shape.path.optional()
  })).min(1).max(1000)
})
