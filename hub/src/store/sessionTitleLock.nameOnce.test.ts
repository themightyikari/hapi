import { afterEach, describe, expect, it } from 'bun:test'
import {
    metadataHasDurableTitle,
    preserveSessionTitle,
    setNameOnceTitlePolicyEnabled
} from './sessionTitleLock'

afterEach(() => {
    setNameOnceTitlePolicyEnabled(false)
})

describe('name_once agent title policy', () => {
    it('treats name and summary as durable, not promptTitle', () => {
        expect(metadataHasDurableTitle({ promptTitle: 'First prompt' })).toBe(false)
        expect(metadataHasDurableTitle({ name: 'Spawned' })).toBe(true)
        expect(metadataHasDurableTitle({ summary: { text: 'Native' } })).toBe(true)
    })

    it('auto-locks the first agent title on an untitled session', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', name: 'First title' }
        )
        expect(next).toMatchObject({
            name: 'First title',
            titleLocked: true,
            titleLockSource: 'name_once'
        })
    })

    it('keeps legacy padlocks stamped as user when name_once turns on', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            { path: '/p', host: 'h', name: 'Pinned', titleLocked: true },
            { path: '/p', host: 'h', name: 'Pinned', thinking: true }
        )
        expect(next).toMatchObject({
            name: 'Pinned',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })

    it('locks a name supplied at create time', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(null, {
            path: '/p', host: 'h', name: 'Peer #271: name once'
        })
        expect(next).toMatchObject({ name: 'Peer #271: name once' })
        expect(next).toMatchObject({ titleLocked: true, titleLockSource: 'name_once' })
    })

    it('does not re-lock an unlocked durable title on ordinary agent metadata updates', () => {
        setNameOnceTitlePolicyEnabled(true)
        const unlocked = {
            path: '/p', host: 'h', name: 'Original', active: true, titleLocked: false
        }
        const heartbeat = preserveSessionTitle(
            unlocked,
            { path: '/p', host: 'h', name: 'Original', active: true, thinking: true }
        )
        expect(heartbeat).toMatchObject({ name: 'Original', thinking: true })
        expect(heartbeat).not.toHaveProperty('titleLocked', true)
    })

    it('protects an imported summary even before metadata.name exists', () => {
        setNameOnceTitlePolicyEnabled(true)
        const withSummary = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', summary: { text: 'Hub auto title' } }
        )
        expect(withSummary).toMatchObject({ summary: { text: 'Hub auto title' } })
        expect(withSummary).toMatchObject({ titleLocked: true })
        expect(preserveSessionTitle(withSummary, { name: 'Agent rewrite', thinking: true }))
            .toEqual({ summary: { text: 'Hub auto title' }, titleLocked: true, titleLockSource: 'name_once', thinking: true })
    })

    it('blocks further agent renames once locked, but unlock allows one more then re-locks', () => {
        setNameOnceTitlePolicyEnabled(true)
        const locked = preserveSessionTitle(
            { path: '/p', host: 'h', name: 'Original', titleLocked: true },
            { path: '/p', host: 'h', name: 'Agent rewrite' }
        )
        expect(locked).toMatchObject({ name: 'Original', titleLocked: true })

        const unlocked = preserveSessionTitle(
            { path: '/p', host: 'h', name: 'Original', titleLocked: true },
            { path: '/p', host: 'h', name: 'Original' },
            { allowTitleUpdate: true, titleLocked: false }
        )
        expect(unlocked).toMatchObject({ name: 'Original' })
        expect(unlocked).toMatchObject({ titleLocked: false })

        const renamed = preserveSessionTitle(
            unlocked,
            { path: '/p', host: 'h', name: 'Better title' }
        )
        expect(renamed).toMatchObject({ name: 'Better title', titleLocked: true })
    })

    it('preserves spawn-style labels supplied by PATCH', () => {
        setNameOnceTitlePolicyEnabled(true)
        const spawned = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', name: '372 live-verify spawn label' },
            { allowTitleUpdate: true }
        )
        expect(spawned).toMatchObject({ name: '372 live-verify spawn label' })
        expect(spawned).toMatchObject({ titleLocked: true })

        const named = preserveSessionTitle(
            spawned,
            { path: '/p', host: 'h', name: '372 content-based name once' }
        )
        expect(named).toMatchObject({
            name: '372 live-verify spawn label',
            titleLocked: true,
            titleLockSource: 'name_once'
        })
    })

    it('locks when the rename dialog explicitly sets the padlock under name_once', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', name: 'Manual' },
            { allowTitleUpdate: true, titleLocked: true }
        )
        expect(next).toMatchObject({
            name: 'Manual',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })

    it('keeps manual edits even when the client omits the padlock', () => {
        setNameOnceTitlePolicyEnabled(true)
        const renamed = preserveSessionTitle(
            { path: '/p', host: 'h', name: 'spawn' },
            { path: '/p', host: 'h', name: 'Briefing title' },
            { allowTitleUpdate: true }
        )
        expect(renamed).toMatchObject({ name: 'Briefing title', titleLocked: true })
        expect(preserveSessionTitle(renamed, { name: 'Agent', titleLocked: false }))
            .toMatchObject({ name: 'Briefing title', titleLocked: true })

        const stayLocked = preserveSessionTitle(
            { path: '/p', host: 'h', name: 'Pinned', titleLocked: true, titleLockSource: 'user' },
            { path: '/p', host: 'h', name: 'Still pinned' },
            { allowTitleUpdate: true }
        )
        expect(stayLocked).toMatchObject({
            name: 'Still pinned',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })

    it('does not auto-lock when policy is allow_rename', () => {
        setNameOnceTitlePolicyEnabled(false)
        const next = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', name: 'Agent' }
        )
        expect(next).toMatchObject({ name: 'Agent' })
        expect(next).not.toHaveProperty('titleLocked', true)
    })

    it('ignores name_once locks after switching back to allow_rename', () => {
        setNameOnceTitlePolicyEnabled(false)
        const next = preserveSessionTitle(
            {
                path: '/p',
                host: 'h',
                name: 'Named once',
                titleLocked: true,
                titleLockSource: 'name_once'
            },
            { path: '/p', host: 'h', name: 'Agent rename after policy off' }
        )
        expect(next).toMatchObject({ name: 'Agent rename after policy off' })
        expect(next).not.toHaveProperty('titleLocked', true)
    })

    it('protects existing names on the first agent write after upgrade', () => {
        setNameOnceTitlePolicyEnabled(true)
        const saved = preserveSessionTitle({ name: 'Original' }, { name: 'Agent', titleLocked: false, path: '/new' })
        expect(saved).toMatchObject({ name: 'Original', path: '/new', titleLocked: true })
        const renamed = preserveSessionTitle(saved, { name: 'Manual' }, { allowTitleUpdate: true })
        expect(preserveSessionTitle(renamed, { name: 'Replay' }))
            .toMatchObject({ name: 'Manual', titleLocked: true })
    })

    it('lets provisional titles become real titles before locking', () => {
        setNameOnceTitlePolicyEnabled(true)
        const draft = preserveSessionTitle(null, { promptTitle: 'First prompt' })
        expect(draft).not.toHaveProperty('titleLocked')
        expect(preserveSessionTitle(draft, { name: 'First title' }))
            .toMatchObject({ name: 'First title', titleLocked: true })
    })

    it('still enforces explicit user locks under allow_rename', () => {
        setNameOnceTitlePolicyEnabled(false)
        const next = preserveSessionTitle(
            {
                path: '/p',
                host: 'h',
                name: 'Pinned',
                titleLocked: true,
                titleLockSource: 'user'
            },
            { path: '/p', host: 'h', name: 'Should not stick' }
        )
        expect(next).toMatchObject({
            name: 'Pinned',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })

    it('records an explicit padlock click as a user lock even over a raced name_once stamp', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            {
                path: '/p',
                host: 'h',
                name: 'Original',
                titleLocked: true,
                titleLockSource: 'name_once'
            },
            { path: '/p', host: 'h', name: 'Edited by user' },
            { allowTitleUpdate: true, titleLocked: true }
        )
        expect(next).toMatchObject({
            name: 'Edited by user',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })

    it('locks carried titles during resume', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', name: 'Carried from prior row' }
        )
        expect(next).toMatchObject({ name: 'Carried from prior row', titleLocked: true })
    })

    it('hub title carry-forward still protects a locked source title', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            {
                path: '/p',
                host: 'h',
                name: 'Source pinned',
                titleLocked: true,
                titleLockSource: 'user'
            },
            { path: '/p', host: 'h', name: 'Replacement already named' }
        )
        expect(next).toMatchObject({
            name: 'Source pinned',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })
})
