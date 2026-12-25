import { useEffect, useId, useRef, useState } from 'react'
import { cn } from '@/lib/utils'

export type EmberMood = 'awake' | 'happy' | 'scanning' | 'sleep'

interface Spark {
  id: number
  dx: string
  dy: string
}

export function EmberCompanion({
  mood,
  say,
  sparkKey,
  onPoke,
}: {
  mood: EmberMood
  say: string
  sparkKey: number
  onPoke?: () => void
}) {
  const uid = useId().replace(/:/g, '')
  const wrapRef = useRef<HTMLDivElement>(null)
  const eyesRef = useRef<SVGGElement>(null)
  const [sparks, setSparks] = useState<Spark[]>([])
  const sparkSeq = useRef(0)

  useEffect(() => {
    if (sparkKey <= 0) return
    const batch: Spark[] = Array.from({ length: 7 }, (_, i) => {
      const angle = (Math.PI * 2 * i) / 7 + (Math.random() - 0.5) * 0.4
      const dist = 26 + Math.random() * 22
      return {
        id: ++sparkSeq.current,
        dx: `${Math.cos(angle) * dist}px`,
        dy: `${Math.sin(angle) * dist - 10}px`,
      }
    })
    setSparks(batch)
    const t = setTimeout(() => setSparks([]), 720)
    return () => clearTimeout(t)
  }, [sparkKey])

  useEffect(() => {
    const resetEyes = () => {
      if (eyesRef.current) eyesRef.current.style.transform = ''
    }
    if (mood !== 'awake') {
      resetEyes()
      return
    }
    const mq =
      typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
    let reduced = !!mq?.matches
    const isReduced = () => reduced || document.documentElement.dataset.motion === 'reduced'

    let center: { x: number; y: number } | null = null
    let measuredAt = 0
    const invalidateCenter = () => {
      center = null
      measuredAt = 0
    }
    const updateCenter = (now: number) => {
      const rect = wrapRef.current?.getBoundingClientRect()
      center = rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null
      measuredAt = now
    }

    let raf = 0
    let lastX = 0
    let lastY = 0
    const onMove = (e: MouseEvent) => {
      if (document.hidden || isReduced()) return
      lastX = e.clientX
      lastY = e.clientY
      if (raf) return
      raf = requestAnimationFrame((now) => {
        raf = 0
        if (document.hidden || isReduced()) {
          resetEyes()
          return
        }
        if (!center || now - measuredAt > 500) updateCenter(now)
        const el = eyesRef.current
        if (!center || !el) return
        const dx = lastX - center.x
        const dy = lastY - center.y
        const angle = Math.atan2(dy, dx)
        const dist = Math.min(2.6, Math.hypot(dx, dy) / 90)
        el.style.transform = `translate(${(Math.cos(angle) * dist).toFixed(2)}px, ${(Math.sin(angle) * dist).toFixed(2)}px)`
      })
    }
    const onPointerEnter = () => invalidateCenter()
    const onMotionChange = (e: MediaQueryListEvent) => {
      reduced = e.matches
      if (isReduced()) resetEyes()
    }
    const onVisibility = () => {
      if (document.hidden) {
        if (raf) {
          cancelAnimationFrame(raf)
          raf = 0
        }
      } else {
        invalidateCenter()
      }
    }

    const wrap = wrapRef.current
    const ro = typeof ResizeObserver !== 'undefined' && wrap ? new ResizeObserver(invalidateCenter) : null
    if (ro && wrap) ro.observe(wrap)
    wrap?.addEventListener('pointerenter', onPointerEnter, { passive: true })
    window.addEventListener('mousemove', onMove, { passive: true })
    window.addEventListener('resize', invalidateCenter, { passive: true })
    window.addEventListener('scroll', invalidateCenter, { passive: true, capture: true })
    document.addEventListener('visibilitychange', onVisibility)
    mq?.addEventListener('change', onMotionChange)
    return () => {
      wrap?.removeEventListener('pointerenter', onPointerEnter)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('resize', invalidateCenter)
      window.removeEventListener('scroll', invalidateCenter, true)
      document.removeEventListener('visibilitychange', onVisibility)
      mq?.removeEventListener('change', onMotionChange)
      ro?.disconnect()
      if (raf) cancelAnimationFrame(raf)
      resetEyes()
    }
  }, [mood])

  const bodyGrad = `emberBody-${uid}`
  const coreGrad = `emberCore-${uid}`

  return (
    <div className="flex flex-col items-center gap-2 select-none">
      <div
        ref={wrapRef}
        role="button"
        tabIndex={0}
        aria-label="Aries"
        onClick={onPoke}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onPoke?.()
          }
        }}
        className={cn('td-ember-wrap', mood)}
      >
        <div className="td-ember-halo" />
        <div className="pointer-events-none absolute inset-0 z-30 overflow-visible">
          {sparks.map((s) => (
            <span
              key={s.id}
              className="td-spark"
              style={
                {
                  left: '36px',
                  top: '36px',
                  '--dx': s.dx,
                  '--dy': s.dy,
                } as React.CSSProperties
              }
            />
          ))}
        </div>
        <span className="td-zzz">zZz</span>
        <svg className="td-ember-svg" viewBox="0 0 100 100" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={bodyGrad} x1="50" y1="10" x2="50" y2="92" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#f2b263" />
              <stop offset="48%" stopColor="#d9744e" />
              <stop offset="100%" stopColor="#b85334" />
            </linearGradient>
            <radialGradient id={coreGrad} cx="50%" cy="62%" r="42%">
              <stop offset="0%" stopColor="#ffe7b8" stopOpacity="0.9" />
              <stop offset="100%" stopColor="#e58657" stopOpacity="0" />
            </radialGradient>
          </defs>
          <path
            d="M50 10 C55 24, 71 29, 77 45 C83 61, 74 84, 50 86 C26 84, 17 61, 23 45 C28 31, 41 25, 44 16 C46 21, 49 20, 50 10 Z"
            fill={`url(#${bodyGrad})`}
          />
          <ellipse cx="50" cy="60" rx="22" ry="20" fill={`url(#${coreGrad})`} />

          {mood === 'happy' ? (
            <g>
              <path
                d="M35.5 56 Q40 50.5 44.5 56"
                stroke="#2a1d17"
                strokeWidth="2.6"
                strokeLinecap="round"
                fill="none"
              />
              <path
                d="M55.5 56 Q60 50.5 64.5 56"
                stroke="#2a1d17"
                strokeWidth="2.6"
                strokeLinecap="round"
                fill="none"
              />
              <ellipse cx="33" cy="61" rx="4.2" ry="2.2" fill="#ffe1ba" opacity="0.65" />
              <ellipse cx="67" cy="61" rx="4.2" ry="2.2" fill="#ffe1ba" opacity="0.65" />
            </g>
          ) : mood === 'sleep' ? (
            <g>
              <path d="M36 57 Q40 61 44 57" stroke="#2a1d17" strokeWidth="2.3" strokeLinecap="round" fill="none" />
              <path d="M56 57 Q60 61 64 57" stroke="#2a1d17" strokeWidth="2.3" strokeLinecap="round" fill="none" />
            </g>
          ) : (
            <g className="td-ember-eyes">
              <g ref={eyesRef}>
                <circle cx={40} cy={56} r="3.4" fill="#2a1d17" />
                <circle cx={60} cy={56} r="3.4" fill="#2a1d17" />
                <circle cx={41.1} cy={54.8} r="1.1" fill="#fffaf0" />
                <circle cx={61.1} cy={54.8} r="1.1" fill="#fffaf0" />
              </g>
              <ellipse cx="33" cy="62" rx="3.8" ry="2" fill="#ffd4a8" opacity="0.45" />
              <ellipse cx="67" cy="62" rx="3.8" ry="2" fill="#ffd4a8" opacity="0.45" />
            </g>
          )}
        </svg>
      </div>
      {say && (
        <div className="rounded-full border border-border bg-card px-3.5 py-1.5 text-[13px] text-foreground shadow-xs">
          {say}
        </div>
      )}
    </div>
  )
}
