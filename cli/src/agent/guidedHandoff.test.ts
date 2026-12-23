import { expect, it } from 'vitest'
import { ownershipIssue } from './guidedHandoff'

const t = { pid: 31, flavor: 'codex' as const, nativeId: 'thread', machineId: 'device', directory: '/lab', sessionId: 'chat' }
const parent = { pid: 31, parent: 1, name: 'hapi.exe', matches: true }
const child = { pid: 40, parent: 31, name: 'codex.exe', matches: true }
const independent = { pid: 15, parent: 1, name: 'ssh', matches: false }
it('allows only a known worker and rejects a dependent compute process', () => {
    expect(ownershipIssue([parent, child, independent], t, true)).toBeUndefined()
    expect(ownershipIssue([parent, child, { ...independent, parent: 40 }], t, true)).toMatch(/SSH/)
    expect(ownershipIssue([parent, child, { ...child, pid: 444, parent: 1 }], t, true)).toMatch(/client/)
})
it('does not treat a missing probe, running worker or external client as a free device', () => {
    expect(ownershipIssue([], t, false)).toBeTruthy()
    expect(ownershipIssue([parent], t, false)).toBeTruthy()
    expect(ownershipIssue([child], t, false)).toBeTruthy()
    expect(ownershipIssue([{ ...child, name: 'node' }], t, false)).toBeTruthy()
    expect(ownershipIssue([independent], t, false)).toBeUndefined()
})
