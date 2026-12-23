import { useSyncExternalStore } from 'react'

const key = 'hapi-reading'
export const readingDefaults = { size: 17, list: 15, listGap: 22, code: 14, gap: 12, width: 820, spacing: 165, font: 'sans' as 'sans' | 'serif' | 'mono' }
type Reading = typeof readingDefaults

export const readingRanges = {
    size: { min: 8, max: 26, step: 1 },
    list: { min: 8, max: 26, step: 1 },
    listGap: { min: 0, max: 40, step: 1 },
    code: { min: 8, max: 24, step: 1 },
    spacing: { min: 100, max: 200, step: 5 },
    gap: { min: 0, max: 32, step: 1 },
    width: { min: 320, max: 1200, step: 20 }
} as const

function readSize(key: keyof typeof readingRanges, value: unknown): number {
    const { min, max, step } = readingRanges[key]
    return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
        && (value - min) % step === 0 ? value : readingDefaults[key]
}

const fonts = {
    sans: 'var(--reading-sans)',
    serif: 'Charter, "Iowan Old Style", Georgia, serif',
    mono: '"SFMono-Regular", Consolas, "Liberation Mono", monospace'
}

function parse(raw: string | null): Reading {
    try {
        const { size, list, listGap, width, font, spacing, code, gap } = JSON.parse(raw ?? '{}')
        return {
            size: readSize('size', size),
            list: readSize('list', list),
            listGap: readSize('listGap', listGap),
            code: readSize('code', code),
            gap: readSize('gap', gap),
            width: readSize('width', width),
            spacing: readSize('spacing', spacing),
            font: font === 'serif' || font === 'mono' ? font : 'sans'
        }
    } catch {
        return readingDefaults
    }
}

let current = readingDefaults
const listeners = new Set<() => void>()

function apply(next: Reading) {
    current = next
    const style = document.documentElement.style
    style.setProperty('--reading-size', String(next.size))
    style.setProperty('--reading-list', next.list + 'px')
    style.setProperty('--reading-list-gap', next.listGap + 'px')
    style.setProperty('--reading-code', next.code + 'px')
    style.setProperty('--reading-gap', next.gap + 'px')
    style.setProperty('--reading-width', next.width + 'px')
    style.setProperty('--reading-spacing', String(next.spacing / 100))
    style.setProperty('--reading-font', fonts[next.font])
    listeners.forEach(fn => fn())
}

function onStorage(e: StorageEvent) {
    if (e.key === key || e.key === null) apply(parse(e.newValue))
}

export function initializeReading() {
    try {
        apply(parse(localStorage.getItem(key)))
    } catch {
        apply(readingDefaults)
    }
    window.addEventListener('storage', onStorage)
}

function change(next: Reading) {
    apply(next)
    try {
        if (next === readingDefaults) localStorage.removeItem(key)
        else localStorage.setItem(key, JSON.stringify(next))
    } catch {
        // The preference still works for this tab with storage disabled.
    }
}

function subscribe(fn: () => void) {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
}

export function useReading() {
    return [useSyncExternalStore(subscribe, () => current, () => readingDefaults), change] as const
}
