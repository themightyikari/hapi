import { createHash, randomUUID } from 'node:crypto'
import { access, readFile, writeFile, rename, mkdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

export async function hasGap(file: string) {
    return access(file).then(() => true, e => {
        if (e.code !== 'ENOENT') throw e
        return false
    })
}

export function gapFile(directory: string, sid: string, thread: string) {
    return join(directory, createHash('sha256').update(JSON.stringify([sid, thread])).digest('hex') + '.native-gap')
}

function digest(turn: Record<string, unknown>) {
    // Keep chat text out of the checkpoint. Ignore transient rendering and timing fields.
    const items = Array.isArray(turn.items) ? turn.items.map(item => [
        item.id, item.type, item.type === 'agentMessage' ? item.text :
            item.type === 'userMessage' && Array.isArray(item.content)
                ? item.content.map((p: { type: string, text?: string }) => [p.type, p.text]) : null
    ]) : []
    return createHash('sha256').update(JSON.stringify([turn.id, turn.status, items])).digest('hex')
}

export async function markGap(directory: string, sid: string, thread: string, last: string, turn?: Record<string, unknown>) {
    const file = gapFile(directory, sid, thread)
    const temp = file + '.' + randomUUID()
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(temp, turn ? last + '\n' + digest(turn) : last, { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
}

// A lazy chat normally loads only the latest turn. Walk backward to the release
// boundary instead. Replay through the existing stable-ID projection in order.
export async function nativeGap(file: string, read: (cursor?: string) => Promise<Record<string, unknown>>) {
    const checkpoint = await readFile(file, 'utf8').catch(e => {
        if (e.code === 'ENOENT') return undefined
        throw e
    })
    if (checkpoint === undefined) return undefined
    const [last, fingerprint] = checkpoint.split('\n')
    if (!last) throw new Error('Incomplete handoff checkpoint')
    let cursor: string | undefined
    const seen = new Set<string>()
    const turns: unknown[] = []
    for (;;) {
        const page = await read(cursor)
        if (!Array.isArray(page.data)) throw new Error('Invalid native history')
        for (const turn of page.data) {
            if (!turn?.id || typeof turn.id !== 'string') throw new Error('Unknown native turn')
            turns.push(turn)
            if (turn.id === last) {
                if (fingerprint && digest(turn) !== fingerprint) throw new Error('Native turn changed since release. Keep the checkpoint for review.')
                return turns.reverse()
            }
        }
        if (!page.nextCursor || typeof page.nextCursor !== 'string' || seen.has(page.nextCursor)) {
            throw new Error('Native history changed since release. Keep the checkpoint for review.')
        }
        cursor = page.nextCursor
        seen.add(cursor)
    }
}

export async function finishGap(file: string) {
    await unlink(file).catch(e => { if (e.code !== 'ENOENT') throw e })
}
