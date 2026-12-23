import { useMutation } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { getMessageWindowState, markMessagesConsumed, markMessagesDispatching, markMessagesIndeterminate, markMessagesRequeued, reconcileQueuedLocalIds } from '@/lib/message-window-store'
import { useTranslation } from '@/lib/use-translation'
import { useToast } from '@/lib/toast-context'

type SteerQueuedMessageInput = {
    sessionId: string
    messageId: string
}

/**
 * Mutation: deliver one queued message into the active turn (native steer).
 *
 * Non-optimistic on purpose: the CLI acknowledges the steer via the existing
 * `messages-consumed` event, which flips the row to invoked and removes it from
 * the floating bar. An optimistic removal here would fight that event and
 * would need a revert path for the failure case anyway.
 *
 * On a failed attempt the persisted state distinguishes requeue from uncertain delivery.
 */
export function useSteerQueuedMessage(api: ApiClient | null) {
    const { t } = useTranslation()
    const { addToast } = useToast()

    // A refusal can race a dispatching event and a dropped requeue event.
    // Read the persisted outcome before exposing another attempt.
    async function reconcile(sessionId: string, localId: string, accepted: boolean) {
        if (!api) return
        const current = () => getMessageWindowState(sessionId).messages.find(message => message.localId === localId)
        const before = current()
        // A successful RPC can beat the pending SSE. Hold the row without
        // claiming invocation, but never replace an already observed outcome.
        if (!before || before.invokedAt !== null) return
        if (before.deliveryState === 'indeterminate' && (accepted || !before.deliveryPending)) return
        if (accepted) markMessagesDispatching(sessionId, [localId])
        const pending = current()
        try {
            const state = await api.getQueuedState(sessionId, [localId])
            const invoked = state.invokedLocalMessages.find(message => message.localId === localId)
            if (invoked) {
                markMessagesConsumed(sessionId, [localId], invoked.invokedAt)
            } else if (current() === pending) {
                if (state.dispatchingLocalIds?.includes(localId)) {
                    markMessagesDispatching(sessionId, [localId])
                } else if (state.indeterminateLocalIds?.includes(localId)) {
                    markMessagesIndeterminate(sessionId, [localId])
                } else if (state.queuedLocalIds.includes(localId)) {
                    markMessagesRequeued(sessionId, [localId])
                } else {
                    reconcileQueuedLocalIds(sessionId, [localId], [])
                }
            }
        } catch {
            // An unavailable readback is not evidence of rejection or
            // delivery. Preserve the hold until SSE/reconnect reconciles it.
        }
    }

    const mutation = useMutation({
        mutationFn: async (input: SteerQueuedMessageInput) => {
            if (!api) {
                throw new Error('API unavailable')
            }
            return api.steerMessage(input.sessionId, input.messageId)
        },
        onSuccess: async (result, input) => {
            if (result.status === 'failed') {
                if (result.localId) await reconcile(input.sessionId, result.localId, false)
                addToast({
                    title: t('queuedMessages.steerFailed'),
                    body: result.error ?? '',
                    sessionId: input.sessionId,
                    url: window.location.href,
                })
                return
            }
            if (result.status === 'invoked' && result.message.localId && typeof result.message.invokedAt === 'number') {
                // The CLI consumed this message before the steer arrived. If the
                // messages-consumed SSE was missed while the row was still
                // queued, reconcile it now so the queued bar cannot keep a
                // stale actionable row (mirrors useCancelQueuedMessage).
                markMessagesConsumed(input.sessionId, [result.message.localId], result.message.invokedAt)
            }
            if (result.status === 'steered') {
                await reconcile(input.sessionId, result.localId, true)
            }
        },
        onError: async (error, input) => {
            const row = getMessageWindowState(input.sessionId).messages.find(message => message.id === input.messageId)
            if (row?.localId) await reconcile(input.sessionId, row.localId, false)
            addToast({
                title: t('queuedMessages.steerFailed'),
                body: error instanceof Error ? error.message : '',
                sessionId: input.sessionId,
                url: window.location.href,
            })
        },
    })

    return mutation
}
