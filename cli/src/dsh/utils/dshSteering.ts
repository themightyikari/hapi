import type { AcpSdkBackend } from '@/agent/backends/acp'
import type { DshSession } from '../session'
import type { DshMode } from '../types'
import { buildDshPromptContent } from './dshPromptContent'

type Session = Pick<DshSession, 'queue'> & {
    client: Pick<DshSession['client'], 'sessionId' | 'updateAgentState' | 'setSteerDeliveryState'
        | 'emitSteerIndeterminate' | 'emitMessagesConsumed'>
}
type Result = { steered: boolean; error?: string }
const failed = (error: string): Result => ({ steered: false, error })

/** Owns exactly one foreground prompt. No second session/prompt or implicit cancel. */
export class DshSteering {
    private active = false
    private pending?: Promise<Result>
    mayHaveSteered = false
    private readonly modelId?: string

    constructor(
        private session: Session,
        private backend: AcpSdkBackend,
        private sessionId: string,
        private mode: DshMode,
        private blocked: () => boolean
    ) {
        this.modelId = backend.getConfigOptionByCategory(sessionId, 'model')?.currentValue
    }

    readonly timing = {
        onSent: () => {
            if (!this.blocked()) this.publish(true)
        },
        onAnswered: () => this.close()
    }

    private publish(steeringActive: boolean) {
        this.active = steeringActive
        this.session.client.updateAgentState(state => ({ ...state, steeringActive }))
    }

    close() {
        if (this.active) this.publish(false)
    }

    async drain() {
        this.close()
        await this.pending
    }

    private available() {
        return this.active && !this.blocked() && this.backend.isPromptRequestInFlight()
    }

    async steer(payload: unknown): Promise<Result> {
        const localId = (payload as { localId?: unknown } | null)?.localId
        if (typeof localId !== 'string' || !localId) return failed('Missing localId')
        if (this.pending || !this.available()) return failed('No available DSH turn')
        try {
            this.pending = this.dispatch(localId)
            return await this.pending
        } finally {
            this.pending = undefined
        }
    }

    private async dispatch(localId: string): Promise<Result> {
        const { client, queue } = this.session
        const row = queue.takeByLocalId(localId)
        if (!row) return failed('Message not in queue')
        const item = row.item
        // Attachments separate queue batches, but belong to the individual message.
        const images = item.mode.imageAttachments
        if (item.isolate || item.internal || item.mode.model !== this.mode.model ||
            item.mode.modelReasoningEffort !== this.mode.modelReasoningEffort ||
            (!item.message.trim() && !images?.length) || item.message.trimStart().startsWith('/')) {
            queue.restoreReservation(row)
            return failed('Use a normal message with the current model and reasoning settings')
        }
        const params: Record<string, unknown> = { sessionId: this.sessionId, localId, text: item.message }
        if (images?.length) {
            if (!this.backend.supportsDshImageSteering() || !this.modelId || !client.sessionId) {
                queue.restoreReservation(row)
                return failed('This DSH worker cannot steer images. The message will run next.')
            }
            // Never dispatch just the caption if an upload failed authorization or reading.
            try {
                const prompt = await buildDshPromptContent(this.backend, item.message, images, {
                    sessionId: client.sessionId, onNotice: () => {}
                })
                const blocks = prompt.filter(block => block.type === 'image')
                if (blocks.length !== images.length) throw new Error('Incomplete image batch')
                params.images = blocks
                params.modelId = this.modelId
            } catch {
                queue.restoreReservation(row)
                return failed('Could not prepare all images for steering. Check the queued attachments.')
            }
            if (!this.available()) {
                queue.restoreReservation(row)
                return failed('The turn ended or needs approval. The message remains queued.')
            }
        }
        if (!queue.beginReservationDispatch(row)) return failed('Steer cancelled')
        const uncertain = () => {
            if (queue.markReservationIndeterminate(row)) client.emitSteerIndeterminate([localId])
            return failed('DSH delivery is uncertain. Check the conversation before retrying.')
        }
        try {
            if (!await client.setSteerDeliveryState([localId], 'dispatching')) return uncertain()
            if (row.state !== 'dispatching') return failed('Steer cancelled')
            if (this.available()) {
                const previous = this.mayHaveSteered
                this.mayHaveSteered = true
                const reply = await this.backend.sendExtensionRequest<{ accepted?: boolean }>(
                    '_hapi/steer', params, { timeoutMs: 5000 }
                )
                if (reply?.accepted === true) {
                    if (!queue.commitReservation(row)) return uncertain()
                    client.emitMessagesConsumed([localId], { steered: true })
                    return { steered: true }
                }
                if (reply?.accepted !== false) return uncertain()
                this.mayHaveSteered = previous
            }
            if (row.originIndeterminate || !await client.setSteerDeliveryState([localId], 'queued')) return uncertain()
            if (!queue.restoreReservation(row)) return failed('Steer cancelled')
            return failed('DSH did not accept the correction. Message remains queued.')
        } catch {
            // A broken pipe after dispatch is not proof of non-delivery.
            return uncertain()
        }
    }
}
