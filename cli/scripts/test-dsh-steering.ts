// Invoked by tools/dsh-steer/smoke.py with a fresh DSH profile and a loopback model.
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createDshBackend } from '../src/dsh/utils/dshBackend'
import { DshSteering } from '../src/dsh/utils/dshSteering'
import type { DshMode } from '../src/dsh/types'
import { MessageQueue2 } from '../src/utils/MessageQueue2'

const cwd = process.env.TEST_PROJECT
assert(cwd && process.env.HAPI_DSH_ACP_CONFIG && process.env.HAPI_MOCK_KEY === 'dummy')
const backend = createDshBackend(process.env, { permissionMode: 'read-only' })
const queue = new MessageQueue2<DshMode>(() => 'test')
const events: string[] = []
try {
    await backend.initialize()
    assert(backend.supportsDshSteering())
    const sessionId = await backend.newSession({ cwd, mcpServers: [] })
    const steering = new DshSteering({ queue, client: {
        updateAgentState(update) { events.push(update({}).steeringActive ? 'open' : 'closed') },
        async setSteerDeliveryState(_, state) { events.push(state); return true },
        emitMessagesConsumed(ids, options) {
            assert.deepEqual(ids, ['row'])
            assert(options?.steered)
            events.push('accepted')
        },
        emitSteerIndeterminate() { throw new Error('Indeterminate steering delivery') }
    } }, backend, sessionId, 'test', () => false)
    const first = backend.prompt(sessionId, [{ type: 'text', text: 'ORIGINAL_47BF' }], () => {},
        { timing: steering.timing })
    void first.catch(() => {})
    try {
        for (let i = 0; i < 400 && !existsSync(join(cwd, 'ready')); i++) await delay(25)
        assert(existsSync(join(cwd, 'ready')))
        queue.push('STEER_47BF', {}, 'row')
        assert.deepEqual(await steering.steer({ localId: 'row' }), { steered: true })
        assert.equal(queue.size(), 0)
        assert(backend.isPromptRequestInFlight())
    } finally {
        writeFileSync(join(cwd, 'release'), '')
    }
    await first
    await steering.drain()
    assert.deepEqual(events, ['open', 'dispatching', 'accepted', 'closed'])
    console.log('HAPI', events)
} finally {
    await backend.disconnect()
}
