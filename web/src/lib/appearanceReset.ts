// Optional release-specific link. Only its digest goes in the build. Never
// clear origin storage: login, drafts, devices and chat options live there too.
export async function applyAppearanceReset(expected: string | undefined): Promise<boolean> {
    const match = /^#appearance-reset=([a-f0-9]{64})$/.exec(location.hash)
    if (!expected || !match) return false
    try {
        const url = new URL(location.href)
        url.hash = ''
        history.replaceState(history.state, '', url)
        const marker = 'hapi-appearance-reset'
        if (localStorage.getItem(marker) === expected) return false
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(match[1]))
        const digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
        if (digest !== expected) return false
        localStorage.setItem('hapi-appearance', 'dark')
        for (const key of ['hapi-color-theme', 'hapi-theme-colors', 'hapi-font-scale', 'hapi-reading', 'hapi-chat-scale']) {
            localStorage.removeItem(key)
        }
        localStorage.setItem(marker, expected)
        return true
    } catch {
        // HAPI must still start when the browser blocks storage.
        return false
    }
}
