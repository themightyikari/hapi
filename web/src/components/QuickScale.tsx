import { useEffect, useLayoutEffect, useState } from 'react'
import { getFontScaleOptions, useFontScale } from '@/hooks/useFontScale'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'

const textKey = 'hapi-chat-scale'
const sizes = getFontScaleOptions().map(option => option.value)
const textSizes = [...sizes, 1.4, 1.5, 1.6]

function readTextSize() {
    try {
        const size = Number(localStorage.getItem(textKey))
        if (textSizes.includes(size)) return size
    } catch { /* Private storage unavailable */ }
    return 1
}

function Stepper<T extends number>({ name, value, steps, change }: {
    name: string; value: T; steps: readonly T[]; change: (next: T) => void
}) {
    const index = steps.indexOf(value)
    const style = 'size-10 rounded-xl bg-[var(--app-subtle-bg)] text-xl disabled:opacity-30'
    return <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="text-sm font-medium">{name}</span>
        <div className="flex items-center gap-1">
            <button type="button" disabled={index <= 0} aria-label={'Decrease ' + name}
                className={style} onClick={() => change(steps[index - 1])}>−</button>
            <output className="w-14 text-center text-sm tabular-nums">{Math.round(value * 100)}%</output>
            <button type="button" disabled={index >= steps.length - 1} aria-label={'Increase ' + name}
                className={style} onClick={() => change(steps[index + 1])}>+</button>
        </div>
    </div>
}

export function QuickScale() {
    const [open, setOpen] = useState(false)
    const { fontScale, setFontScale } = useFontScale()
    const [text, setText] = useState(readTextSize)
    useLayoutEffect(() => {
        document.documentElement.style.setProperty('--hapi-chat-scale', String(text))
    }, [text])
    useEffect(() => {
        const sync = (e: StorageEvent) => {
            if (e.key === textKey) setText(readTextSize())
        }
        window.addEventListener('storage', sync)
        return () => window.removeEventListener('storage', sync)
    }, [])
    function updateText(next: number) {
        setText(next)
        try {
            localStorage.setItem(textKey, String(next))
            window.dispatchEvent(new StorageEvent('storage', { key: textKey, newValue: String(next) }))
        } catch { /* Keep this view usable when storage is disabled */ }
    }

    return <>
        <button type="button" className="mx-1 h-9 shrink-0 rounded-lg px-2 text-sm font-semibold text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]"
            aria-label="Text and app size" title="Text and app size" onClick={() => setOpen(true)}>Aa</button>
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent className="flex max-h-[90dvh] max-w-sm flex-col gap-3 overflow-y-auto [&>*]:shrink-0">
                <DialogHeader><DialogTitle>Text and app size</DialogTitle></DialogHeader>
                <Stepper name="App" value={fontScale} steps={sizes} change={setFontScale} />
                <Stepper name="Chat text" value={text} steps={textSizes} change={updateText} />
                <p className="happy-chat-text rounded-xl bg-[var(--app-subtle-bg)] p-3">Your messages will look like this.</p>
                <div className="flex items-center justify-between text-sm">
                    <button type="button" className="p-2 text-[var(--app-link)]" onClick={() => { setFontScale(1); updateText(1) }}>Reset sizes</button>
                    <button type="button" className="rounded-lg bg-[var(--app-button)] px-4 py-2 font-medium text-[var(--app-button-text)]" onClick={() => setOpen(false)}>Done</button>
                </div>
            </DialogContent>
        </Dialog>
    </>
}
