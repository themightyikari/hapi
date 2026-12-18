type TitleWriteOptions = {
    allowTitleUpdate?: boolean
    titleLocked?: boolean
    /** Override process-wide name-once policy for tests. */
    nameOnce?: boolean
}

const record = (value: unknown): Record<string, unknown> | null =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : null

let nameOnceEnabled = false

/** Hub settings apply this so create/update paths auto-lock under name_once. */
export function setNameOnceTitlePolicyEnabled(enabled: boolean): void {
    nameOnceEnabled = enabled === true
}

export function isNameOnceTitlePolicyEnabled(): boolean {
    return nameOnceEnabled
}

/** Trimmed metadata.name, or empty when absent. */
export function metadataSessionName(meta: Record<string, unknown> | null | undefined): string {
    if (!meta) return ''
    return typeof meta.name === 'string' ? meta.name.trim() : ''
}

// Match display priority, excluding provisional prompt, path and ID fallbacks.
function durableTitle(meta: Record<string, unknown> | null | undefined): string {
    const summary = record(meta?.summary)?.text
    return metadataSessionName(meta) || (typeof summary === 'string' ? summary.trim() : '')
}

export function metadataHasDurableTitle(meta: Record<string, unknown> | null | undefined): boolean {
    return durableTitle(meta) !== ''
}

function stampLock(
    result: Record<string, unknown>,
    source: 'user' | 'name_once'
): void {
    result.titleLocked = true
    result.titleLockSource = source
}

/**
 * name_once policy stamps only enforce while the policy is on. Explicit user /
 * legacy padlocks (missing source) always enforce. Switching to allow_rename
 * must not leave owners unlocking every auto-locked row by hand (#2831).
 */
function priorLockIsActive(
    previous: Record<string, unknown> | null,
    nameOnce: boolean
): boolean {
    if (previous?.titleLocked !== true) return false
    if (previous.titleLockSource === 'name_once' && !nameOnce) return false
    return true
}

/** Only a user title save may change the lock; enforce against the raw persisted row. */
export function preserveSessionTitle(prior: unknown, incoming: unknown, options?: TitleWriteOptions): unknown {
    const previous = record(prior)
    const nameOnce = options?.nameOnce ?? nameOnceEnabled
    const locked = options?.titleLocked ?? priorLockIsActive(previous, nameOnce)
    // Older rows may predate the policy. Only an explicit unlock allows
    // an agent to replace a durable title already present in the store.
    const keepExisting = nameOnce && previous?.titleLocked !== false && metadataHasDurableTitle(previous)
    const protectTitle = (priorLockIsActive(previous, nameOnce) || keepExisting) && !options?.allowTitleUpdate
    const next = record(incoming)
    if (!next && !locked && !protectTitle && !nameOnce) return incoming
    const result = { ...(next ?? previous ?? {}) }
    delete result.titleLocked
    delete result.titleLockSource
    if (protectTitle) {
        for (const key of ['name', 'summary'] as const) {
            if (Object.prototype.hasOwnProperty.call(previous, key)) result[key] = previous![key]
            else delete result[key]
        }
    }
    if (locked) {
        // Preserve an existing stamp. Legacy rows without titleLockSource are
        // upstream #2072 user padlocks — do not rewrite them to name_once just
        // because the live policy flipped on (#372 cold review).
        // Explicit titleLocked:true (padlock click) always records a user lock,
        // even if a name_once stamp raced in first (#2831). Omitted titleLocked
        // keeps the prior source.
        const priorSource = previous?.titleLockSource
        const source: 'user' | 'name_once' =
            options?.allowTitleUpdate && options?.titleLocked === true
                ? 'user'
                : priorSource === 'name_once'
                    ? 'name_once'
                    : 'user'
        stampLock(result, source)
    } else if (nameOnce) {
        // Persist a deliberate unlock through heartbeats until the title changes.
        // Agent payloads cannot create or remove this exception.
        const unchanged = durableTitle(previous) === durableTitle(result)
        if (options?.titleLocked === false || (previous?.titleLocked === false && unchanged)) {
            result.titleLocked = false
        } else if (metadataHasDurableTitle(result)) {
            stampLock(result, 'name_once')
        }
    }
    return result
}
