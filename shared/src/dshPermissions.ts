import { z } from 'zod'

export const DSH_RULES = ['read', 'edit', 'bash', 'git', 'ssh'] as const
export const DSH_PROFILES = ['read-only', 'ask', 'default', 'auto-edit', 'safe-yolo', 'yolo', 'custom'] as const
export const DshPolicySchema = z.object({
    mode: z.enum(DSH_PROFILES),
    allow: z.array(z.enum(DSH_RULES)).max(DSH_RULES.length).optional()
}).strict().refine(p => p.mode === 'custom' ? p.allow !== undefined : p.allow === undefined)
export type DshPolicy = z.infer<typeof DshPolicySchema>
export const DshPermissionChangeSchema = z.object({
    revision: z.string().min(1).max(64),
    policy: DshPolicySchema.nullable(),
    confirmFullAccess: z.boolean().optional()
}).strict().refine(c => c.policy?.mode !== 'yolo' || c.confirmFullAccess === true)
export type DshPermissionChange = z.infer<typeof DshPermissionChangeSchema>
export const DshPermissionStateSchema = z.object({
    revision: z.string(),
    current: DshPolicySchema,
    sandboxExceptionsTagged: z.boolean().optional(),
    pending: DshPolicySchema.nullable(),
    phase: z.enum(['ready', 'waiting', 'restarting', 'failed']),
    error: z.string().optional()
})
export type DshPermissionState = z.infer<typeof DshPermissionStateSchema>

export function isDshSandboxException(input: unknown, title?: string): boolean {
    if (title?.startsWith('Sandbox exception · ')) return true
    if (!input || typeof input !== 'object') return false
    return 'sandbox_permissions' in input || 'sandboxPermissions' in input ||
        'sandbox_exception' in input || 'sandboxException' in input
}

export function dshSandbox(mode: DshPolicy['mode']) {
    return mode === 'read-only' ? 'read-only' : mode === 'yolo' ? 'danger-full-access' : 'workspace-write'
}

export function dshLaunchMode(mode: DshPolicy['mode']) {
    return mode === 'read-only' || mode === 'yolo' || mode === 'safe-yolo' ? mode : 'default'
}
