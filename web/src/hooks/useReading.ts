import { useSyncExternalStore } from 'react'

const key = 'hapi-reading'
export const readingDefaults = { size: 17, code: 14, gap: 12, width: 820, spacing: 165, font: 'sans' as 'sans' | 'serif' | 'mono' }
type Reading = typeof readingDefaults
const fonts = {
    sans: 'var(--reading-sans)',
    serif: 'Charter, "Iowan Old Style", Georgia, serif',
    mono: '"SFMono-Regular", Consolas, "Liberation Mono", monospace'
}

function parse(raw: string | null): Reading {
    try {
        const { size, width, font, spacing, code, gap } = JSON.parse(raw ?? '{}')
        return {
            size: Number.isInteger(size) && size >= 14 && size <= 26 ? size : readingDefaults.size,
            code: Number.isInteger(code) && code >= 11 && code <= 24 ? code : readingDefaults.code,
            gap: Number.isInteger(gap) && gap >= 4 && gap <= 32 ? gap : readingDefaults.gap,
            width: Number.isInteger(width) && width >= 600 && width <= 1200 ? width : readingDefaults.width,
            spacing: Number.isInteger(spacing) && spacing >= 135 && spacing <= 200 ? spacing : readingDefaults.spacing,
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
