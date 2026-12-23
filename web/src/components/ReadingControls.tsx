import * as Popover from '@radix-ui/react-popover'
import { useFontScale, type FontScale } from '@/hooks/useFontScale'
import { readingDefaults, useReading } from '@/hooks/useReading'
import { useTranslation } from '@/lib/use-translation'

function Slider({ label, value, unit, min, max, step, change }: {
    label: string
    value: number
    unit: string
    min: number
    max: number
    step: number
    change: (n: number) => void
}) {
    return (
        <div className="reading-slider">
            <span>{label}</span>
            <span className="reading-value">{value}{unit}</span>
            <div className="reading-track">
                <button type="button" aria-label={label + ' −'} disabled={value <= min}
                    onClick={() => change(Math.max(min, value - step))}>−</button>
                <input type="range" aria-label={label} aria-valuetext={value + unit}
                    min={min} max={max} step={step} value={value}
                    style={{ backgroundSize: (value - min) / (max - min) * 100 + '% 4px, 100% 4px' }}
                    onChange={event => change(event.currentTarget.valueAsNumber)} />
                <button type="button" aria-label={label + ' +'} disabled={value >= max}
                    onClick={() => change(Math.min(max, value + step))}>+</button>
            </div>
        </div>
    )
}

export function ReadingControls() {
    const { t } = useTranslation()
    const [reading, setReading] = useReading()
    const { fontScale, setFontScale } = useFontScale()
    return (
        <div className="reading-controls">
            <div className="reading-title">
                <strong>{t('reading.title')}</strong>
                <button type="button" onClick={() => {
                    setReading(readingDefaults)
                    setFontScale(1)
                }}>{t('reading.reset')}</button>
            </div>
            <div className="reading-faces" role="group" aria-label={t('reading.font')}>
                {(['sans', 'serif', 'mono'] as const).map(font => (
                    <button type="button" key={font} data-face={font} aria-pressed={reading.font === font}
                        onClick={() => setReading({ ...reading, font })}>{t(`reading.${font}`)}</button>
                ))}
            </div>
            <Slider label={t('reading.text')} value={reading.size} unit=" px" min={14} max={26} step={1}
                change={size => setReading({ ...reading, size })} />
            <Slider label={t('reading.spacing')} value={reading.spacing} unit="%" min={135} max={200} step={5}
                change={spacing => setReading({ ...reading, spacing })} />
            <Slider label={t('reading.scale')} value={Math.round(fontScale * 100)} unit="%" min={80} max={130} step={5}
                change={scale => setFontScale((scale / 100) as FontScale)} />
            <div className="reading-width">
                <Slider label={t('reading.width')} value={reading.width} unit=" px" min={600} max={1200} step={20}
                    change={width => setReading({ ...reading, width })} />
            </div>
        </div>
    )
}

export function ReadingButton() {
    const { t } = useTranslation()
    return (
        <Popover.Root>
            <Popover.Trigger type="button" className="reading-trigger" title={t('reading.title')} aria-label={t('reading.title')}>
                Aa
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content align="end" collisionPadding={12} sideOffset={10}
                    className="reading-panel" aria-label={t('reading.title')}>
                    <ReadingControls />
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
