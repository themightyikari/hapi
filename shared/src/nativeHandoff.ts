import { z } from 'zod'

export const NativeAction = z.enum(['send', 'when-idle', 'cancel', 'open', 'check', 'return'])
export type NativeAction = z.infer<typeof NativeAction>
export const NativeTarget = z.object({
    flavor: z.enum(['codex', 'claude', 'dsh']),
    nativeId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/),
    machineId: z.string().min(1),
    directory: z.string().min(1),
    sessionId: z.string().min(1),
    pid: z.number().int().positive()
})
export type NativeTarget = z.infer<typeof NativeTarget>
export const NativeStorageRequest = NativeTarget.pick({ machineId: true, nativeId: true, directory: true })
    .extend({ action: z.literal('storage') }).strict()
export const NativeStorage = z.object({
    sourceBytes: z.number().int().nonnegative(),
    availableBytes: z.number().int().nonnegative().optional()
})
export type NativeStorage = z.infer<typeof NativeStorage>
export const NativeProbe = z.object({ action: z.enum(['prepare', 'open', 'check']), target: NativeTarget })
export const NativeResult = z.object({
    state: z.enum(['ready', 'opened', 'free', 'pending', 'blocked', 'guided']),
    reason: z.string().max(240).optional()
})
export type NativeResult = z.infer<typeof NativeResult>
export type NativeLocation = {
    id: string
    app: string
    device: string
    tailnet: boolean
    phase: 'hapi' | 'waiting' | 'releasing' | 'released' | 'opened' | 'returning' | 'review'
    reason?: string
    active: boolean
    busy: boolean
    guided?: boolean
    resume?: { command: string, directory: string }
    deepSeek?: 'archive' | 'live'
}
