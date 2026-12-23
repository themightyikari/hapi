import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkpointClaude, replayClaude } from './nativeGap'
import { getProjectPath } from './utils/path'

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }))
vi.mock('@/configuration', () => ({ configuration: { get happyHomeDir() { return process.env.CLAUDE_CONFIG_DIR } } }))

let root: string
let cwd: string
const client = { sessionId: 'hub', sendClaudeSessionMessage: vi.fn(), flush: vi.fn(async () => true) }

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'claude-native-gap-'))
    vi.stubEnv('CLAUDE_CONFIG_DIR', root)
    cwd = join(root, 'lab')
    mkdirSync(getProjectPath(cwd), { recursive: true })
    vi.clearAllMocks()
})
afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
})
function write(ids: string[]) {
    const rows = ids.map((uuid, index) => ({
        type: index % 2 ? 'assistant' : 'user', uuid, parentUuid: ids[index - 1] ?? null,
        message: { content: uuid }
    }))
    writeFileSync(join(getProjectPath(cwd), 'native.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'))
}

it('replays only native additions, retries with stable IDs and retires a confirmed checkpoint', async () => {
    write(['a', 'b'])
    expect(await checkpointClaude('hub', cwd, 'native')).toBe(true)
    write(['a', 'b', 'c', 'd'])
    client.flush.mockResolvedValueOnce(false)
    await expect(replayClaude(client, cwd, 'native')).rejects.toThrow('confirm')
    await replayClaude(client, cwd, 'native')
    await replayClaude(client, cwd, 'native')
    expect(client.sendClaudeSessionMessage.mock.calls.map(call => call[1])).toEqual([
        'claude-native-c', 'claude-native-d', 'claude-native-c', 'claude-native-d'
    ])
})
it('refuses a changed branch and preserves the original checkpoint', async () => {
    write(['a', 'b'])
    await checkpointClaude('hub', cwd, 'native')
    write(['a', 'x'])
    await expect(replayClaude(client, cwd, 'native')).rejects.toThrow('changed')
    expect(client.sendClaudeSessionMessage).not.toHaveBeenCalled()
    write(['a', 'b', 'c'])
    await replayClaude(client, cwd, 'native')
    expect(client.sendClaudeSessionMessage).toHaveBeenCalledTimes(1)
})
it('declines an empty transcript', async () => {
    write([])
    expect(await checkpointClaude('hub', cwd, 'native')).toBe(false)
})
