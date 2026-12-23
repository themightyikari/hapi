import type { SessionEndReason } from '@hapi/protocol'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'

type RpcHandlerManagerLike = {
    registerHandler<TRequest = unknown, TResponse = unknown>(
        method: string,
        handler: (params: TRequest) => Promise<TResponse> | TResponse
    ): void
}

type LocalHandoffLifecycle = {
    setArchiveReason: (reason: string) => void
    setSessionEndReason: (reason: SessionEndReason) => void
    cleanupAndExit: (codeOverride?: number) => Promise<void>
}

export function registerLocalHandoffHandler(
    rpcHandlerManager: RpcHandlerManagerLike,
    lifecycle: LocalHandoffLifecycle,
    canRelease?: (target: import('@hapi/protocol').NativeTarget) => boolean | Promise<boolean>
): void {
    if (canRelease && process.env.HAPI_NATIVE_HANDOFF === '1') {
        rpcHandlerManager.registerHandler(RPC_METHODS.NativeRelease, async raw => {
            const { NativeTarget } = await import('@hapi/protocol')
            const target = NativeTarget.safeParse(raw)
            if (!target.success || target.data.pid !== process.pid || !await canRelease(target.data)) return { accepted: false }
            lifecycle.setArchiveReason('Handed off to native app')
            lifecycle.setSessionEndReason('handoff')
            setImmediate(() => { void lifecycle.cleanupAndExit(0) })
            return { accepted: true }
        })
    }
    rpcHandlerManager.registerHandler(RPC_METHODS.HandoffLocal, () => {
        lifecycle.setArchiveReason('Handed off to local terminal')
        lifecycle.setSessionEndReason('handoff')
        setImmediate(() => {
            void lifecycle.cleanupAndExit(0)
        })
        return { ok: true }
    })
}
