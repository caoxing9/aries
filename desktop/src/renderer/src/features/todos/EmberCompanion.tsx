// Living Aries Ember companion: subtle breathing halo, cursor-tracking eyes,
// playful ember sparks on action/poke, and peaceful sleeping state when clear.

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
  const [eyeOffset, setEyeOffset] = useState({ x: 0, y: 0 })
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
    if (mood !== 'awake') {
      setEyeOffset({ x: 0, y: 0 })
      return
    }
    let raf = 0
    const onMove = (e: MouseEvent) => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        const rect = wrapRef.current?.getBoundingClientRect()
        if (!rect) return
        const cx = rect.left + rect.width / 2
        const cy = rect.top + rect.height / 2
        const angle = Math.atan2(e.clientY - cy, e.clientX - cx)
        const dist = Math.min(2.6, Math.hypot(e.clientX - cx, e.clientY - cy) / 90)
        setEyeOffset({ x: Math.cos(angle) * dist, y: Math.sin(angle) * dist })
      })
    }
    window.addEventListener('mousemove', onMove, { passive: true })
    return () => {
      window.removeEventListener('mousemove', onMove)
      if (raf) cancelAnimationFrame(raf)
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
              <circle cx={40 + eyeOffset.x} cy={56 + eyeOffset.y} r="3.4" fill="#2a1d17" />
              <circle cx={60 + eyeOffset.x} cy={56 + eyeOffset.y} r="3.4" fill="#2a1d17" />
              <circle cx={41.1 + eyeOffset.x} cy={54.8 + eyeOffset.y} r="1.1" fill="#fffaf0" />
              <circle cx={61.1 + eyeOffset.x} cy={54.8 + eyeOffset.y} r="1.1" fill="#fffaf0" />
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
