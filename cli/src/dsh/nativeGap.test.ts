import { afterEach, it, expect, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { checkpointDsh, replayDsh } from './nativeGap'

const config = vi.hoisted(() => ({ happyHomeDir: '' }))
const read = vi.hoisted(() => vi.fn())
vi.mock('@/configuration', () => ({ configuration: config }))
vi.mock('../modules/common/localSessions/sources/dsh', () => ({ ownedDshTranscript: read }))
afterEach(async () => {
    if (config.happyHomeDir) await rm(config.happyHomeDir, { recursive: true, force: true })
    config.happyHomeDir = ''
    vi.clearAllMocks()
})

it('replays only the new native DSH text with stable ids and retains the checkpoint on errors', async () => {
    config.happyHomeDir = await mkdtemp(join(tmpdir(), 'dsh-handoff-'))
    const output = { sessionId: 'hub', flush: vi.fn().mockResolvedValue(false), sendUserMessage: vi.fn(), sendAgentMessage: vi.fn() }
    const user = { id: 'm1', content: { role: 'user', content: { text: 'first' } } }
    read.mockResolvedValue([user])
    await checkpointDsh('hub', '/project', 'id')
    read.mockResolvedValue([{ ...user, id: 'rewritten' }])
    await expect(replayDsh(output, '/project', 'id')).rejects.toThrow('changed')
    expect(output.sendUserMessage).not.toHaveBeenCalled()
    read.mockResolvedValue([user, { id: 'm2', content: { role: 'user', content: { text: 'native' } } },
        { id: 'm3', content: { role: 'agent', content: { data: { message: 'done' } } } }])
    await expect(replayDsh(output, '/project', 'id')).rejects.toThrow('confirm')
    output.flush.mockResolvedValue(true)
    await replayDsh(output, '/project', 'id')
    await replayDsh(output, '/project', 'id')
    expect(output.sendUserMessage.mock.calls).toEqual([['native', undefined, 'm2'], ['native', undefined, 'm2']])
    expect(output.sendAgentMessage.mock.calls).toEqual([[{ message: 'done' }, 'm3'], [{ message: 'done' }, 'm3']])
})
