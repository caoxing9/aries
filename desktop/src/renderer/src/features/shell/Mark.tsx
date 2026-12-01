import corona from '@/assets/mark/corona@2x.png'
import moon from '@/assets/mark/moon@2x.png'
import sky from '@/assets/mark/sky@2x.png'

/** Sophon's mark: the sky, the corona and the moon, one on another, in a rounded tile (`kit::mark`). */
export function Mark({ size = 72 }: { size?: number }) {
  return (
    <div className="relative shrink-0 shadow-lg" style={{ width: size, height: size, borderRadius: size * 0.24 }}>
      <div className="absolute inset-0 overflow-hidden" style={{ borderRadius: size * 0.24 }}>
        {[sky, corona, moon].map((src) => (
          <img key={src} src={src} alt="" draggable={false} className="absolute inset-0 size-full" />
        ))}
      </div>
    </div>
  )
}
