// Follow-ups ("待办"): AI-Agent-native deferred mental loops across three
// purpose-built views — 3-card Fanned Hand ("待处理"), Logarithmic Multi-Year
// Horizon ("稍后提醒"), and Collapsible Monthly Stamped Stubs ("已完成").

import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  LayoutGrid,
  ListTodo,
  RefreshCw,
  RotateCcw,
  Search,
  Volume2,
  VolumeX,
} from 'lucide-react'
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { showPage } from '@/store/app'
import { EmberCompanion, type EmberMood } from '../todos/EmberCompanion'
import {
  avatarChar,
  bucketSubtitle,
  type CardFilterKind,
  cardBadgeOf,
  cardCategory,
  codeLocOf,
  draftTextOf,
  emberGreeting,
  formatInputDate,
  formatShortDate,
  groupCompletedByMonth,
  HORIZON_BUCKETS,
  hasEditableDraft,
  horizonBucketFor,
  isCheckableItem,
  isDoneItem,
  isLaterItem,
  isNowItem,
  parseInputDate,
  primaryActionLabel,
  targetTimestampForBucket,
} from '../todos/lib'
import { isTodoSoundEnabled, playTodoSound, setTodoSoundEnabled } from '../todos/sound'
import {
  acceptTodo,
  checkBatchTodos,
  checkTodo,
  completeTodo,
  dismissTodo,
  ensureTodoSubscription,
  loadTodos,
  prepareTodoAction,
  pullTodoNow,
  reopenTodo,
  runTodoAction,
  setTodoEnabled,
  snoozeTodo,
  undoLastTodo,
  updateTodoDraft,
  useTodos,
} from '../todos/store'
import type { HorizonBucketKey, PreparedAction, TodoItem } from '../todos/types'
import '../todos/todos.css'

type Shelf = 'now' | 'later' | 'done'
type DoneFilter = 'all' | 'auto' | 'manual'

const CHAPTER_PAGE_SIZE = 8
const SWIPE_DEADZONE = 16
const SWIPE_COMMIT = 165

function needsPrimaryConfirm(item: TodoItem): boolean {
  if (item.status === 'proposed') return false
  return (
    item.action.kind === 'plugin_action' || item.action.kind === 'mock_message' || item.action.kind === 'start_agent'
  )
}

const POKE_LINES = [
  '我在帮你盯着呢',
  '有新兼容代码我会自动记下来',
  '想先处理哪张，直接点它就行',
  '不用记在脑子里，交给我就好',
]

function TodosPage() {
  const enabled = useTodos((s) => s.enabled)
  const items = useTodos((s) => s.items)
  const loaded = useTodos((s) => s.loaded)
  const checkingIds = useTodos((s) => s.checkingIds)
  const batchChecking = useTodos((s) => s.batchChecking)
  const undoEntry = useTodos((s) => s.undoEntry)

  const [shelf, setShelf] = useState<Shelf>('now')
  const [soundOn, setSoundOn] = useState<boolean>(() => isTodoSoundEnabled())
  const [nowFilter, setNowFilter] = useState<CardFilterKind>('all')
  const [peekGrid, setPeekGrid] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [flipped, setFlipped] = useState(false)

  // Card animation state for the active center card.
  const [anim, setAnim] = useState<{
    id: string
    seal?: { text: string; tone: 'primary' | 'success' }
    fly?: 'left' | 'right' | 'up'
    ripping?: boolean
  } | null>(null)
  const [busy, setBusy] = useState(false)

  // Pointer drag state for left/right swipe on center card.
  // Live (dx, dy) stays in refs and mutates DOM transforms inside rAF so dragging causes zero 120Hz re-renders.
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragZone, setDragZone] = useState<'none' | 'left' | 'right'>('none')
  const draggingIdRef = useRef<string | null>(null)
  const dragDeltaRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 })
  const dragRafRef = useRef(0)
  const activeCardRef = useRef<HTMLDivElement | null>(null)
  const leftHintRef = useRef<HTMLDivElement | null>(null)
  const rightHintRef = useRef<HTMLDivElement | null>(null)
  const dragOrigin = useRef<{ id: string; x: number; y: number; pointerId: number } | null>(null)
  const dragCrossed = useRef<'none' | 'left' | 'right'>('none')
  const wheelLock = useRef(0)

  // Editable draft overrides keyed by item id.
  const [draftEdits, setDraftEdits] = useState<Record<string, string>>({})

  // Inline zero-modal 2-phase confirmation (server-issued preview + single-use confirmToken).
  const [pendingConfirm, setPendingConfirm] = useState<{
    id: string
    kind: 'primary' | 'dismiss'
    loading?: boolean
    prepared?: PreparedAction
    error?: string
  } | null>(null)
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prepareSeq = useRef(0)
  const mountedRef = useRef(true)

  const clearConfirm = useCallback(() => {
    prepareSeq.current += 1
    if (confirmTimer.current) clearTimeout(confirmTimer.current)
    setPendingConfirm(null)
  }, [])

  const armDismissConfirm = useCallback((id: string) => {
    prepareSeq.current += 1
    if (confirmTimer.current) clearTimeout(confirmTimer.current)
    setPendingConfirm({ id, kind: 'dismiss' })
    playTodoSound('tick')
    confirmTimer.current = setTimeout(() => {
      if (!mountedRef.current) return
      setPendingConfirm((cur) => (cur?.id === id && cur.kind === 'dismiss' ? null : cur))
    }, 8000)
  }, [])

  const armPrimaryConfirm = useCallback(
    async (item: TodoItem) => {
      const seq = prepareSeq.current + 1
      prepareSeq.current = seq
      if (confirmTimer.current) clearTimeout(confirmTimer.current)
      setPendingConfirm({ id: item.id, kind: 'primary', loading: true })
      playTodoSound('tick')
      const draft = draftEdits[item.id]
      const res = await prepareTodoAction(item.id, draft)
      if (!mountedRef.current || prepareSeq.current !== seq) return
      if (res.ok) {
        setPendingConfirm({ id: item.id, kind: 'primary', prepared: res.prepared })
        confirmTimer.current = setTimeout(() => {
          if (!mountedRef.current || prepareSeq.current !== seq) return
          setPendingConfirm((cur) => (cur?.id === item.id && cur.kind === 'primary' ? null : cur))
        }, 60_000)
      } else {
        setPendingConfirm({ id: item.id, kind: 'primary', error: res.error })
      }
    },
    [draftEdits],
  )

  // Living Ember reactive mood & transient message.
  const [emberMoodOverride, setEmberMoodOverride] = useState<EmberMood | null>(null)
  const [emberTransientSay, setEmberTransientSay] = useState<string | null>(null)
  const [sparkKey, setSparkKey] = useState(0)
  const emberTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pokeCount = useRef(0)

  // Tab pulse feedback.
  const [tabPulse, setTabPulse] = useState<{ shelf: Shelf; ok?: boolean } | null>(null)
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Tab 2 ("稍后提醒") drag-to-reschedule & exact date picker.
  const [draggingLaterId, setDraggingLaterId] = useState<string | null>(null)
  const [dragOverBucket, setDragOverBucket] = useState<HorizonBucketKey | null>(null)
  const [dragOverNowTab, setDragOverNowTab] = useState(false)
  const [dateModalId, setDateModalId] = useState<string | null>(null)
  const [dateInput, setDateInput] = useState('')
  const bucketRefs = useRef<Partial<Record<HorizonBucketKey, HTMLDivElement | null>>>({})

  // Tab 3 ("已完成") filter, search, collapsible monthly chapters & pagination.
  const [doneFilter, setDoneFilter] = useState<DoneFilter>('all')
  const [doneSearch, setDoneSearch] = useState('')
  const [openChapters, setOpenChapters] = useState<Record<string, boolean>>({})
  const [chapterLimits, setChapterLimits] = useState<Record<string, number>>({})

  useEffect(() => {
    mountedRef.current = true
    ensureTodoSubscription()
    void loadTodos()
    return () => {
      mountedRef.current = false
      if (confirmTimer.current) clearTimeout(confirmTimer.current)
      if (emberTimer.current) clearTimeout(emberTimer.current)
      if (pulseTimer.current) clearTimeout(pulseTimer.current)
      if (dragRafRef.current) cancelAnimationFrame(dragRafRef.current)
    }
  }, [])

  const nowAll = useMemo(() => {
    const list = items.filter(isNowItem)
    // Sort due before proposed, newest updated first.
    return list.sort((a, b) => {
      const rank = (it: TodoItem) => (it.status === 'due' || it.status === 'checking' ? 0 : 1)
      return rank(a) - rank(b) || b.updatedAt - a.updatedAt
    })
  }, [items])

  const laterItems = useMemo(
    () =>
      items
        .filter(isLaterItem)
        .sort(
          (a, b) => (a.schedule.remindAt ?? Number.MAX_SAFE_INTEGER) - (b.schedule.remindAt ?? Number.MAX_SAFE_INTEGER),
        ),
    [items],
  )

  const doneItems = useMemo(() => items.filter(isDoneItem), [items])
  const autoResolvedCount = useMemo(() => doneItems.filter((it) => it.status === 'auto_resolved').length, [doneItems])
  const { proposedCount, feishuCount, checkCount } = useMemo(() => {
    let proposed = 0
    let feishu = 0
    let check = 0
    for (const it of nowAll) {
      if (it.status === 'proposed') proposed += 1
      const cat = cardCategory(it)
      if (cat === 'feishu') feishu += 1
      else if (cat === 'check') check += 1
    }
    return { proposedCount: proposed, feishuCount: feishu, checkCount: check }
  }, [nowAll])

  // Prune stale draft overrides for items that have left the "now" shelf.
  useEffect(() => {
    setDraftEdits((prev) => {
      const keys = Object.keys(prev)
      if (keys.length === 0) return prev
      const activeIds = new Set(nowAll.map((it) => it.id))
      if (keys.every((k) => activeIds.has(k))) return prev
      const next: Record<string, string> = {}
      for (const k of keys) {
        if (activeIds.has(k)) next[k] = prev[k]
      }
      return next
    })
  }, [nowAll])

  const nowFiltered = useMemo(() => {
    if (nowFilter === 'all') return nowAll
    return nowAll.filter((it) => cardCategory(it) === nowFilter)
  }, [nowAll, nowFilter])

  const checkableDueItems = useMemo(() => nowAll.filter((it) => it.status === 'due' && isCheckableItem(it)), [nowAll])

  // Keep activeIndex cleanly bounded when cards are removed or filtered.
  const safeIndex = nowFiltered.length > 0 ? Math.min(activeIndex, nowFiltered.length - 1) : 0
  useEffect(() => {
    if (activeIndex !== safeIndex) setActiveIndex(safeIndex)
  }, [activeIndex, safeIndex])

  useEffect(() => {
    if (nowAll.length <= 4 && nowFilter !== 'all') setNowFilter('all')
    if (nowAll.length <= 4 && peekGrid) setPeekGrid(false)
  }, [nowAll.length, nowFilter, peekGrid])

  // Open the newest completed month by default once loaded.
  const doneChapters = useMemo(() => {
    const q = doneSearch.trim().toLowerCase()
    const filtered = doneItems.filter((it) => {
      if (doneFilter === 'auto' && it.status !== 'auto_resolved') return false
      if (doneFilter === 'manual' && it.status === 'auto_resolved') return false
      if (q) {
        const hay =
          `${it.title} ${it.summary} ${it.who?.name ?? ''} ${it.ref?.file ?? ''} ${it.resolution?.note ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
    return groupCompletedByMonth(filtered)
  }, [doneItems, doneFilter, doneSearch])

  const defaultOpenMonth = doneChapters[0]?.monthKey

  const flashEmber = useCallback((mood: EmberMood, say: string, sparks = false, durationMs = 2400) => {
    if (!mountedRef.current) return
    if (emberTimer.current) clearTimeout(emberTimer.current)
    setEmberMoodOverride(mood)
    setEmberTransientSay(say)
    if (sparks) setSparkKey((k) => k + 1)
    emberTimer.current = setTimeout(() => {
      if (!mountedRef.current) return
      setEmberMoodOverride(null)
      setEmberTransientSay(null)
    }, durationMs)
  }, [])

  const pulseTab = useCallback((target: Shelf, ok = false) => {
    if (!mountedRef.current) return
    if (pulseTimer.current) clearTimeout(pulseTimer.current)
    setTabPulse({ shelf: target, ok })
    pulseTimer.current = setTimeout(() => {
      if (!mountedRef.current) return
      setTabPulse(null)
    }, 650)
  }, [])

  // Keyboard shortcuts: Left/Right cycle cards, Escape closes modal/flip, Cmd/Ctrl+Z undoes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement | null)?.isContentEditable
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey && !inInput) {
        if (useTodos.getState().undoEntry) {
          e.preventDefault()
          playTodoSound('tick')
          void undoLastTodo()
        }
        return
      }
      if (e.key === 'Escape') {
        if (pendingConfirm) clearConfirm()
        else if (dateModalId) setDateModalId(null)
        else if (flipped) setFlipped(false)
        else if (peekGrid) setPeekGrid(false)
        return
      }
      if (inInput || shelf !== 'now' || peekGrid || nowFiltered.length <= 1 || busy) return
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        clearConfirm()
        setFlipped(false)
        playTodoSound('tick')
        setActiveIndex((i) => (i - 1 + nowFiltered.length) % nowFiltered.length)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        clearConfirm()
        setFlipped(false)
        playTodoSound('tick')
        setActiveIndex((i) => (i + 1) % nowFiltered.length)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, clearConfirm, dateModalId, flipped, nowFiltered.length, peekGrid, pendingConfirm, shelf])

  const stepCard = useCallback(
    (delta: number) => {
      if (nowFiltered.length <= 1 || busy) return
      clearConfirm()
      setFlipped(false)
      playTodoSound('tick')
      setActiveIndex((i) => (i + delta + nowFiltered.length) % nowFiltered.length)
    },
    [busy, clearConfirm, nowFiltered.length],
  )

  const handleToggleSound = () => {
    const next = !soundOn
    setSoundOn(next)
    setTodoSoundEnabled(next)
    if (next) playTodoSound('tick')
  }

  const handlePokeEmber = () => {
    playTodoSound('poke')
    const line = POKE_LINES[pokeCount.current % POKE_LINES.length]
    pokeCount.current += 1
    flashEmber('happy', line, true, 1800)
  }

  // Primary card action (stamp button or right swipe)
  const executePrimary = useCallback(
    async (item: TodoItem, prepared?: PreparedAction) => {
      if (busy) return
      setBusy(true)
      setFlipped(false)
      try {
        if (item.status === 'proposed') {
          playTodoSound('stamp')
          setAnim({ id: item.id, seal: { text: '已记下', tone: 'primary' } })
          flashEmber('happy', '记好了，到点再叫你', true)
          await new Promise((r) => setTimeout(r, 260))
          if (mountedRef.current) {
            setAnim({ id: item.id, seal: { text: '已记下', tone: 'primary' }, fly: 'right' })
            pulseTab('later')
            await new Promise((r) => setTimeout(r, 220))
          }
          await acceptTodo(item.id, undefined, `已记下「${item.title}」`)
          return
        }

        // If the card's primary action is a check-only card (`action.kind === 'none'` + checkable)
        if (item.action.kind === 'none' && isCheckableItem(item)) {
          setEmberMoodOverride('scanning')
          setEmberTransientSay('正在核实最新代码…')
          const res = await checkTodo(item.id)
          if (!mountedRef.current) return
          if (res?.outcome === 'resolved') {
            playTodoSound('auto')
            setAnim({ id: item.id, seal: { text: '已自清', tone: 'success' } })
            flashEmber('happy', res.message || '已经清理干净了', true, 2600)
            await new Promise((r) => setTimeout(r, 340))
            if (!mountedRef.current) return
            setAnim({ id: item.id, seal: { text: '已自清', tone: 'success' }, fly: 'up' })
            pulseTab('done', true)
            await new Promise((r) => setTimeout(r, 240))
          } else if (res?.outcome === 'waiting') {
            playTodoSound('whoosh')
            setAnim({ id: item.id, fly: 'left' })
            flashEmber('awake', res.message || '还没合并，先挪到稍后提醒')
            pulseTab('later')
            await new Promise((r) => setTimeout(r, 240))
          } else {
            playTodoSound('tick')
            flashEmber('awake', res?.message || '还在主分支，可以直接提醒或改天再看')
          }
          return
        }

        // Plain completion (`action.kind === 'none'` without check) completes directly.
        if (item.action.kind === 'none') {
          const done = await completeTodo(item.id, '已完成')
          if (!mountedRef.current || !done) return
          playTodoSound('stamp')
          setAnim({ id: item.id, seal: { text: '已完成', tone: 'primary' } })
          flashEmber('happy', '漂亮，又清掉一件', true)
          await new Promise((r) => setTimeout(r, 240))
          if (!mountedRef.current) return
          setAnim({ id: item.id, seal: { text: '已完成', tone: 'primary' }, fly: 'right' })
          pulseTab('done', true)
          await new Promise((r) => setTimeout(r, 200))
          return
        }

        // External / handoff actions MUST execute using the server-prepared `confirmToken`.
        if (!prepared) return
        const sealLabel =
          item.action.kind === 'mock_message'
            ? item.action.sealLabel || '已提醒'
            : item.action.kind === 'plugin_action'
              ? '已提醒'
              : '已打开草稿'
        if (item.action.kind === 'plugin_action' || item.action.kind === 'mock_message') {
          setEmberMoodOverride('scanning')
          setEmberTransientSay('正在发送…')
        }
        const res = await runTodoAction(item.id, prepared)
        if (!mountedRef.current) return
        if (res.ok) {
          if (res.handoffOnly) {
            playTodoSound('tick')
            flashEmber('awake', '已打开新对话草稿，处理完后可回到待办完成')
            return
          }
          playTodoSound('stamp')
          setAnim({ id: item.id, seal: { text: sealLabel, tone: 'primary' } })
          flashEmber('happy', `已发给 ${prepared.preview.destination}，轻松一件`, true)
          await new Promise((r) => setTimeout(r, 260))
          if (!mountedRef.current) return
          setAnim({ id: item.id, seal: { text: sealLabel, tone: 'primary' }, fly: 'right' })
          pulseTab('done', true)
          await new Promise((r) => setTimeout(r, 220))
        } else if (res.uncertain) {
          playTodoSound('tick')
          flashEmber('awake', '发送超时未确认，已归入「已完成 · 待确认」', false, 3600)
          pulseTab('done')
        } else {
          setEmberMoodOverride(null)
          setEmberTransientSay(null)
        }
      } finally {
        if (mountedRef.current) {
          setAnim(null)
          setBusy(false)
        }
      }
    },
    [busy, flashEmber, pulseTab],
  )

  // Snooze card (left swipe or back quick defer)
  const executeSnooze = useCallback(
    async (item: TodoItem, opts: { days?: number; remindAt?: number }, sayLabel: string) => {
      if (busy) return
      setBusy(true)
      setFlipped(false)
      try {
        playTodoSound('whoosh')
        setAnim({ id: item.id, fly: 'left' })
        flashEmber('awake', sayLabel, false, 1800)
        pulseTab('later')
        await new Promise((r) => setTimeout(r, 240))
        await snoozeTodo(item.id, opts, sayLabel)
      } finally {
        if (mountedRef.current) {
          setAnim(null)
          setBusy(false)
        }
      }
    },
    [busy, flashEmber, pulseTab],
  )

  // Tear / dismiss card
  const executeDismiss = useCallback(
    async (item: TodoItem) => {
      if (busy) return
      setBusy(true)
      setFlipped(false)
      try {
        playTodoSound('tear')
        setAnim({ id: item.id, ripping: true })
        await new Promise((r) => setTimeout(r, 240))
        if (mountedRef.current) {
          setAnim({ id: item.id, ripping: true, fly: 'left' })
          flashEmber('awake', '撕掉了，以后不再提这件事', false, 1800)
          await new Promise((r) => setTimeout(r, 180))
        }
        await dismissTodo(item.id)
      } finally {
        if (mountedRef.current) {
          setAnim(null)
          setBusy(false)
        }
      }
    },
    [busy, flashEmber],
  )

  // Check a specific card manually (e.g. from card back or check button)
  const executeSingleCheck = useCallback(
    async (item: TodoItem) => {
      if (busy) return
      setBusy(true)
      setEmberMoodOverride('scanning')
      setEmberTransientSay('正在核实最新状态…')
      try {
        const res = await checkTodo(item.id)
        if (!mountedRef.current) return
        if (res?.outcome === 'resolved') {
          playTodoSound('auto')
          setFlipped(false)
          setAnim({ id: item.id, seal: { text: '已自清', tone: 'success' } })
          flashEmber('happy', res.message || '对方已经清掉了，帮你直接销掉', true, 2600)
          await new Promise((r) => setTimeout(r, 340))
          if (!mountedRef.current) return
          setAnim({ id: item.id, seal: { text: '已自清', tone: 'success' }, fly: 'up' })
          pulseTab('done', true)
          await new Promise((r) => setTimeout(r, 240))
        } else if (res?.outcome === 'waiting') {
          playTodoSound('whoosh')
          flashEmber('awake', res.message || 'PR 还没合并，已顺延两天')
          pulseTab('later')
        } else {
          playTodoSound('tick')
          flashEmber('awake', res?.message || '还在主干，可直接提醒对方')
        }
      } finally {
        if (mountedRef.current) {
          setAnim(null)
          setBusy(false)
        }
      }
    },
    [busy, flashEmber, pulseTab],
  )

  const handleBatchCheck = async () => {
    if (batchChecking || checkableDueItems.length === 0) return
    setEmberMoodOverride('scanning')
    setEmberTransientSay(`正在批量核实 ${checkableDueItems.length} 项…`)
    const res = await checkBatchTodos(checkableDueItems.map((it) => it.id))
    if (!mountedRef.current) return
    if (!res.ok) {
      flashEmber('awake', '批量核实失败，稍后再试')
    } else if (res.autoResolvedCount > 0) {
      playTodoSound('auto')
      pulseTab('done', true)
      const tail = res.failedCount > 0 ? `，${res.failedCount} 项未连上` : ''
      flashEmber('happy', `好消息，自动消掉 ${res.autoResolvedCount} 件${tail}`, true, 2800)
    } else if (res.failedCount > 0) {
      playTodoSound('tick')
      flashEmber('awake', `${res.failedCount} 项暂时核实失败，已保留`)
    } else if (res.waitingCount > 0 && res.stillOpenCount === 0) {
      playTodoSound('whoosh')
      pulseTab('later')
      flashEmber('awake', `${res.waitingCount} 项还在等待合并，已顺延`)
    } else {
      playTodoSound('tick')
      flashEmber('awake', '核实完了，这几件都还在主干')
    }
  }

  // Apply current drag offset straight to GPU-composited styles without React re-renders.
  const applyDragFrame = useCallback(() => {
    const { dx, dy } = dragDeltaRef.current
    const cardEl = activeCardRef.current
    if (cardEl) {
      const dragRot = Math.max(-14, Math.min(14, dx * 0.04))
      cardEl.style.transform = `translate3d(${dx}px, ${dy * 0.14}px, 0) rotate(${dragRot}deg)`
    }
    if (leftHintRef.current) {
      const ratio = dx < -24 ? Math.min(1, (-dx - 24) / (SWIPE_COMMIT - 24)) : 0
      leftHintRef.current.style.opacity = ratio > 0 ? (dx <= -SWIPE_COMMIT ? '1' : String(0.45 + ratio * 0.45)) : '0'
    }
    if (rightHintRef.current) {
      const ratio = dx > 24 ? Math.min(1, (dx - 24) / (SWIPE_COMMIT - 24)) : 0
      rightHintRef.current.style.opacity = ratio > 0 ? (dx >= SWIPE_COMMIT ? '1' : String(0.45 + ratio * 0.45)) : '0'
    }
  }, [])

  useLayoutEffect(() => {
    if (draggingId) applyDragFrame()
  }, [draggingId, dragZone, applyDragFrame])

  // Pointer swipe handlers for center card (deliberate 165px commit threshold + tactile detent)
  const onCardPointerDown = (e: ReactPointerEvent<HTMLDivElement>, item: TodoItem) => {
    if (busy || flipped) return
    if ((e.target as HTMLElement).closest('button, textarea, input, a')) return
    dragOrigin.current = { id: item.id, x: e.clientX, y: e.clientY, pointerId: e.pointerId }
    dragCrossed.current = 'none'
    dragDeltaRef.current = { dx: 0, dy: 0 }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const onCardPointerMove = (e: ReactPointerEvent<HTMLDivElement>, item: TodoItem) => {
    const o = dragOrigin.current
    if (!o || o.id !== item.id) return
    const dx = e.clientX - o.x
    const dy = e.clientY - o.y
    if (!draggingIdRef.current) {
      if (Math.abs(dx) < SWIPE_DEADZONE || Math.abs(dx) < Math.abs(dy) * 1.4) return
      draggingIdRef.current = item.id
      setDraggingId(item.id)
    }
    const zone: 'none' | 'left' | 'right' = dx <= -SWIPE_COMMIT ? 'left' : dx >= SWIPE_COMMIT ? 'right' : 'none'
    if (zone !== dragCrossed.current) {
      if (zone !== 'none') playTodoSound('tick')
      dragCrossed.current = zone
      setDragZone(zone)
    }
    dragDeltaRef.current = { dx, dy }
    if (!dragRafRef.current) {
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = 0
        applyDragFrame()
      })
    }
  }

  const onCardPointerEnd = (e: ReactPointerEvent<HTMLDivElement>, item: TodoItem) => {
    const o = dragOrigin.current
    if (!o || o.id !== item.id) return
    dragOrigin.current = null
    dragCrossed.current = 'none'
    if (dragRafRef.current) {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = 0
    }
    if (e.currentTarget.hasPointerCapture(o.pointerId)) {
      e.currentTarget.releasePointerCapture(o.pointerId)
    }
    const finalDx = draggingIdRef.current === item.id ? dragDeltaRef.current.dx : 0
    draggingIdRef.current = null
    dragDeltaRef.current = { dx: 0, dy: 0 }
    if (activeCardRef.current) activeCardRef.current.style.transform = ''
    setDraggingId(null)
    setDragZone('none')
    if (finalDx >= SWIPE_COMMIT) {
      if (needsPrimaryConfirm(item)) {
        void armPrimaryConfirm(item)
      } else {
        void executePrimary(item)
      }
    } else if (finalDx <= -SWIPE_COMMIT) {
      clearConfirm()
      void executeSnooze(item, { days: 3 }, '改天再看，挪到稍后提醒了')
    }
  }

  // Trackpad horizontal scroll cycles the fan smoothly
  const onFanWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (nowFiltered.length <= 1 || busy) return
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 22) {
      const now = Date.now()
      if (now - wheelLock.current < 260) return
      wheelLock.current = now
      stepCard(e.deltaX > 0 ? 1 : -1)
    }
  }

  // Date picker modal helpers
  const openDatePicker = (item: TodoItem) => {
    setDateModalId(item.id)
    setDateInput(formatInputDate(item.schedule.remindAt))
  }

  const applyPresetBucket = async (bucket: HorizonBucketKey) => {
    if (!dateModalId) return
    const targetId = dateModalId
    setDateModalId(null)
    playTodoSound('tick')
    const ts = targetTimestampForBucket(bucket)
    const def = HORIZON_BUCKETS.find((b) => b.key === bucket)
    await snoozeTodo(targetId, { remindAt: ts }, `改到${def?.name ?? '稍后'}提醒`)
    pulseTab('later')
  }

  const applyExactDate = async () => {
    if (!dateModalId) return
    const ts = parseInputDate(dateInput)
    if (!ts) return
    const targetId = dateModalId
    setDateModalId(null)
    playTodoSound('tick')
    await snoozeTodo(targetId, { remindAt: ts, exact: true }, `改到 ${formatShortDate(ts)} 提醒`)
    pulseTab('later')
  }

  // Bucketed items for Tab 2 ("稍后提醒")
  const bucketMap = useMemo(() => {
    const map: Record<HorizonBucketKey, TodoItem[]> = {
      this_week: [],
      next_week: [],
      next_month: [],
      next_quarter: [],
      half_year: [],
      next_year: [],
    }
    for (const it of laterItems) {
      map[horizonBucketFor(it.schedule.remindAt)].push(it)
    }
    return map
  }, [laterItems])

  // Compute Ember live mood & speech
  const anyChecking = batchChecking || Object.keys(checkingIds).length > 0
  const emberMood: EmberMood = emberMoodOverride
    ? emberMoodOverride
    : anyChecking
      ? 'scanning'
      : nowAll.length === 0
        ? 'sleep'
        : 'awake'
  const emberSay = emberTransientSay ?? emberGreeting(nowAll.length, proposedCount, autoResolvedCount)

  if (loaded && !enabled) {
    return (
      <div className="aries-todo-root flex h-full w-full flex-col items-center justify-center gap-4 px-6 text-foreground">
        <div className="drag absolute inset-x-0 top-0 h-9" />
        <EmberCompanion mood="sleep" say="待办功能已关闭" sparkKey={0} />
        <button
          type="button"
          onClick={() => void setTodoEnabled(true)}
          className="h-9 rounded-full bg-primary px-5 text-[13px] font-medium text-primary-foreground shadow-sm transition-opacity hover:opacity-90"
        >
          开启待办
        </button>
      </div>
    )
  }

  return (
    <div className="aries-todo-root relative flex h-full w-full flex-col overflow-hidden text-foreground">
      {/* macOS frameless window drag region */}
      <div className="drag h-9 shrink-0" />

      {/* Clean Top Bar: 3 plain tabs + contextual right actions */}
      <header className="z-10 flex shrink-0 items-center justify-between gap-3 px-7 pt-1 pb-2.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShelf('now')}
            onDragOver={(e) => {
              if (!draggingLaterId) return
              e.preventDefault()
              setDragOverNowTab(true)
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
              setDragOverNowTab(false)
            }}
            onDrop={(e) => {
              e.preventDefault()
              const id = draggingLaterId
              setDraggingLaterId(null)
              setDragOverNowTab(false)
              setDragOverBucket(null)
              if (id) {
                playTodoSound('stamp')
                pulseTab('now')
                void pullTodoNow(id)
                setShelf('now')
              }
            }}
            className={cn(
              'td-tab',
              shelf === 'now' && 'active',
              draggingLaterId && !dragOverNowTab && 'drop-ready',
              dragOverNowTab && 'drag-over',
              tabPulse?.shelf === 'now' && (tabPulse.ok ? 'pulse-ok' : 'pulse'),
            )}
          >
            <span>待处理</span>
            <span className="td-cnt">{nowAll.length}</span>
          </button>

          <button
            type="button"
            onClick={() => setShelf('later')}
            className={cn('td-tab', shelf === 'later' && 'active', tabPulse?.shelf === 'later' && 'pulse')}
          >
            <span>稍后提醒</span>
            <span className="td-cnt">{laterItems.length}</span>
          </button>

          <button
            type="button"
            onClick={() => setShelf('done')}
            className={cn(
              'td-tab',
              shelf === 'done' && 'active',
              tabPulse?.shelf === 'done' && (tabPulse.ok ? 'pulse-ok' : 'pulse'),
            )}
          >
            <span>已完成</span>
            <span className="td-cnt">{doneItems.length}</span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          {autoResolvedCount > 0 && shelf === 'now' && (
            <button
              type="button"
              onClick={() => {
                setDoneFilter('auto')
                setShelf('done')
              }}
              className="inline-flex h-[29px] items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium transition-opacity hover:opacity-85"
              style={{
                borderColor: 'color-mix(in srgb, var(--success) 26%, transparent)',
                background: 'var(--td-success-soft)',
                color: 'var(--success)',
              }}
            >
              <Check className="size-3.5" />
              <span>已自动消掉 {autoResolvedCount} 件</span>
            </button>
          )}

          {shelf === 'now' && checkableDueItems.length > 1 && (
            <button
              type="button"
              disabled={batchChecking}
              onClick={() => void handleBatchCheck()}
              className="inline-flex h-[29px] items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium transition-colors hover:bg-primary hover:text-primary-foreground disabled:opacity-60"
              style={{
                borderColor: 'color-mix(in srgb, var(--primary) 28%, transparent)',
                background: batchChecking ? 'var(--primary)' : 'var(--td-primary-soft)',
                color: batchChecking ? 'var(--primary-foreground)' : 'var(--primary)',
              }}
            >
              <RefreshCw className={cn('size-3', batchChecking && 'animate-spin')} />
              <span>{batchChecking ? '核实中…' : `核实 ${checkableDueItems.length} 项`}</span>
            </button>
          )}

          {shelf === 'now' && nowAll.length > 4 && (
            <button
              type="button"
              aria-label="网格总览"
              title="网格总览"
              onClick={() => {
                playTodoSound('tick')
                setPeekGrid((v) => !v)
              }}
              className={cn(
                'inline-flex size-[30px] items-center justify-center rounded-full border border-border bg-card text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground',
                peekGrid && 'border-primary/40 bg-secondary text-foreground',
              )}
            >
              <LayoutGrid className="size-3.5" />
            </button>
          )}

          <button
            type="button"
            aria-label={soundOn ? '关闭音效' : '开启音效'}
            title={soundOn ? '音效：开' : '音效：关'}
            onClick={handleToggleSound}
            className="inline-flex size-[30px] items-center justify-center rounded-full border border-border bg-card text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            {soundOn ? <Volume2 className="size-3.5" /> : <VolumeX className="size-3.5" />}
          </button>
        </div>
      </header>

      {/* ================================================================
          TAB 1: 待处理 — Living Ember + Symmetric 3-Card Fanned Hand
         ================================================================ */}
      {shelf === 'now' && (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-5 px-6 pb-6">
          <EmberCompanion mood={emberMood} say={emberSay} sparkKey={sparkKey} onPoke={handlePokeEmber} />

          {/* Category filter pills only appear when deck has > 4 cards */}
          {nowAll.length > 4 && (
            <div className="flex items-center gap-1.5">
              {(
                [
                  ['all', '全部', nowAll.length],
                  ['feishu', '飞书提醒', feishuCount],
                  ['check', '待核实', checkCount],
                  ['proposal', '新发现', proposedCount],
                ] as const
              )
                .filter(([, , count]) => count > 0)
                .map(([key, label, count]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      setNowFilter(key)
                      setActiveIndex(0)
                      setFlipped(false)
                    }}
                    className={cn(
                      'h-[25px] rounded-full border border-transparent px-2.5 text-[12px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground',
                      nowFilter === key && 'border-border bg-card font-medium text-foreground',
                    )}
                  >
                    {label} <span className="ml-0.5 text-[11px] opacity-65">{count}</span>
                  </button>
                ))}
            </div>
          )}

          {!loaded && items.length === 0 ? (
            <div className="flex h-[220px] items-center justify-center text-[13px] text-muted-foreground">
              正在读取…
            </div>
          ) : nowFiltered.length === 0 ? (
            <div className="flex h-[188px] w-[340px] flex-col items-center justify-center gap-1.5 rounded-[20px] border border-dashed border-border text-muted-foreground">
              <span className="text-[14px] font-medium text-foreground/80">全部清完</span>
              {laterItems.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShelf('later')}
                  className="mt-1 rounded-full bg-secondary px-3 py-1 text-[12px] text-muted-foreground transition-colors hover:text-foreground"
                >
                  还有 {laterItems.length} 件在稍后提醒
                </button>
              )}
            </div>
          ) : peekGrid ? (
            /* Grid Overview Mode for large decks */
            <div className="scroll-thin min-h-0 w-full flex-1 overflow-y-auto px-1 pt-1 pb-5">
              <div className="mx-auto grid max-w-[880px] grid-cols-[repeat(auto-fill,minmax(225px,1fr))] gap-3">
                {nowFiltered.map((it, idx) => {
                  const badge = cardBadgeOf(it)
                  return (
                    <button
                      key={it.id}
                      type="button"
                      onClick={() => {
                        setActiveIndex(idx)
                        setPeekGrid(false)
                        setFlipped(false)
                        playTodoSound('tick')
                      }}
                      className={cn(
                        'flex flex-col gap-1.5 rounded-[14px] border border-border bg-card p-3.5 text-left transition-all hover:-translate-y-0.5 hover:border-primary/60 hover:shadow-md',
                        idx === safeIndex && 'border-primary/50',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2 text-[11.5px] text-muted-foreground">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-primary"
                            style={{ background: 'var(--td-primary-soft)' }}
                          >
                            {avatarChar(it)}
                          </span>
                          <span className="truncate">{it.who?.name || it.origin.label}</span>
                        </span>
                        <span className="shrink-0 font-mono text-[10.5px] opacity-80">{badge.text}</span>
                      </div>
                      <div className="line-clamp-2 text-[13.5px] font-semibold leading-snug text-foreground">
                        {it.title}
                      </div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground">{codeLocOf(it)}</div>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : (
            /* Symmetric 3-Card Fanned Hand */
            <>
              <div className="td-fan-arena" onWheel={onFanWheel}>
                {nowFiltered.map((item, idx) => {
                  const len = nowFiltered.length
                  const rel = (idx - safeIndex + len) % len
                  let pos: 'pos-center' | 'pos-left' | 'pos-right' | 'pos-hidden' = 'pos-hidden'
                  if (idx === safeIndex) pos = 'pos-center'
                  else if (len === 2) pos = rel === 1 ? 'pos-right' : 'pos-left'
                  else if (rel === 1) pos = 'pos-right'
                  else if (rel === len - 1) pos = 'pos-left'

                  if (pos === 'pos-hidden') return null

                  const isCenter = pos === 'pos-center'
                  const isDragging = isCenter && draggingId === item.id
                  const isScanning = !!checkingIds[item.id] || item.status === 'checking'
                  const cardAnim = anim?.id === item.id ? anim : null
                  const badge = cardBadgeOf(item)
                  const draftValue = draftEdits[item.id] ?? draftTextOf(item)
                  const primaryLabel = primaryActionLabel(item)
                  const leftArmed = isDragging && dragZone === 'left'
                  const rightArmed = isDragging && dragZone === 'right'
                  const activeConfirm = isCenter && pendingConfirm?.id === item.id ? pendingConfirm : null
                  const confirmKind = activeConfirm?.kind ?? null
                  const preparedPreview = confirmKind === 'primary' ? activeConfirm?.prepared?.preview : undefined

                  return (
                    <div
                      key={item.id}
                      ref={isCenter ? activeCardRef : undefined}
                      onPointerDown={isCenter ? (e) => onCardPointerDown(e, item) : undefined}
                      onPointerMove={isCenter ? (e) => onCardPointerMove(e, item) : undefined}
                      onPointerUp={isCenter ? (e) => onCardPointerEnd(e, item) : undefined}
                      onPointerCancel={isCenter ? (e) => onCardPointerEnd(e, item) : undefined}
                      className={cn(
                        'td-fan-card',
                        pos,
                        isDragging && 'dragging',
                        isCenter && flipped && 'flipped',
                        cardAnim?.fly === 'right' && 'fly-right',
                        cardAnim?.fly === 'left' && 'fly-left',
                        cardAnim?.fly === 'up' && 'fly-up',
                      )}
                    >
                      {/* Side card click mask brings clicked neighbor straight to center */}
                      {!isCenter && (
                        <button
                          type="button"
                          aria-label={item.title}
                          onClick={() => {
                            if (busy) return
                            clearConfirm()
                            setFlipped(false)
                            playTodoSound('tick')
                            setActiveIndex(idx)
                          }}
                          className="absolute inset-0 z-30 rounded-[20px] border-0 bg-transparent"
                        />
                      )}

                      <div className="td-ticket-inner">
                        {/* FRONT FACE */}
                        <div className={cn('td-ticket-face', item.status === 'proposed' && 'proposal-face')}>
                          <div className="relative flex flex-1 flex-col justify-between px-[22px] pt-[18px] pb-[13px]">
                            {isScanning && <div className="td-scan-beam" />}

                            {/* Physical Ink Postmark Seal */}
                            {cardAnim?.seal && (
                              <div className={cn('td-ink-seal slam', cardAnim.seal.tone === 'success' && 'success')}>
                                <span>{cardAnim.seal.text}</span>
                              </div>
                            )}

                            {/* Drag intent badges: dashed preview below threshold, solid locked above 165px */}
                            {isDragging && (
                              <>
                                <div
                                  ref={leftHintRef}
                                  className={cn(
                                    'pointer-events-none absolute top-[18px] right-[18px] z-20 rotate-[6deg] rounded-lg border-[1.5px] px-2.5 py-1 text-[12px] font-semibold opacity-0 transition-colors',
                                    leftArmed
                                      ? 'border-solid border-foreground bg-foreground text-background shadow-sm'
                                      : 'border-dashed border-muted-foreground bg-card/85 text-muted-foreground',
                                  )}
                                >
                                  {leftArmed ? '松手 · 挪到稍后' : '继续左滑 · 改天'}
                                </div>
                                <div
                                  ref={rightHintRef}
                                  className={cn(
                                    'pointer-events-none absolute top-[18px] left-[18px] z-20 -rotate-[6deg] rounded-lg border-[1.5px] px-2.5 py-1 text-[12px] font-semibold opacity-0 transition-colors',
                                    rightArmed
                                      ? 'border-solid border-primary bg-primary text-primary-foreground shadow-sm'
                                      : 'border-dashed border-primary/70 bg-card/85 text-primary',
                                  )}
                                >
                                  {rightArmed
                                    ? needsPrimaryConfirm(item)
                                      ? `松手 · 确认${primaryLabel}`
                                      : `松手 · ${primaryLabel}`
                                    : `继续右滑 · ${primaryLabel}`}
                                </div>
                              </>
                            )}

                            {/* Card Head */}
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-2">
                                <span
                                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-[12.5px] font-semibold text-primary"
                                  style={{ background: 'var(--td-primary-soft)' }}
                                >
                                  {avatarChar(item)}
                                </span>
                                <div className="flex min-w-0 flex-col leading-tight">
                                  <span className="truncate text-[13.5px] font-medium text-foreground">
                                    {item.who?.name || '自己'}
                                  </span>
                                  <span className="truncate text-[11px] text-muted-foreground/80">
                                    {item.origin.label || '来自对话'}
                                  </span>
                                </div>
                              </div>
                              <span
                                className="shrink-0 rounded-full px-2.5 py-0.5 font-mono text-[11px]"
                                style={
                                  badge.tone === 'live'
                                    ? { background: 'var(--td-primary-soft)', color: 'var(--primary)' }
                                    : badge.tone === 'warn'
                                      ? { background: 'var(--td-warning-soft)', color: 'var(--warning)' }
                                      : { background: 'var(--secondary)', color: 'var(--muted-foreground)' }
                                }
                              >
                                {badge.text}
                              </span>
                            </div>

                            {/* Card Title or Scrollable Server-Verified Outgoing Preview */}
                            {confirmKind === 'primary' ? (
                              <div
                                className="my-1 flex flex-col gap-1 rounded-[11px] border border-primary/25 px-3 py-2 text-[12px]"
                                style={{ background: 'var(--td-code-bg)' }}
                              >
                                {activeConfirm?.loading ? (
                                  <div className="py-2 text-muted-foreground">正在解析发送目标与完整内容…</div>
                                ) : activeConfirm?.error ? (
                                  <div className="py-1 text-destructive">{activeConfirm.error}</div>
                                ) : preparedPreview ? (
                                  <>
                                    <div className="break-all text-[11px] font-medium leading-[1.35] text-primary">
                                      发往 {preparedPreview.channel} · {preparedPreview.destination}
                                    </div>
                                    <div className="scroll-thin max-h-[76px] overflow-y-auto whitespace-pre-wrap break-words text-[12px] leading-[1.42] text-foreground">
                                      {preparedPreview.text}
                                    </div>
                                  </>
                                ) : null}
                              </div>
                            ) : (
                              <div className="my-1 line-clamp-2 text-[19.5px] font-semibold leading-[1.32] tracking-[-0.02em] text-foreground">
                                {item.title}
                              </div>
                            )}

                            {/* Sub location + Flip trigger */}
                            <div className="flex items-center justify-between gap-2 text-[12px] text-muted-foreground">
                              <code className="min-w-0 truncate font-mono text-[11.5px]">{codeLocOf(item)}</code>
                              {isCenter && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    playTodoSound('flip')
                                    setFlipped(true)
                                  }}
                                  className="shrink-0 rounded-full px-2 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                                >
                                  翻面 ↻
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Perforated Divider */}
                          <div className="td-perf-divider">
                            <span className="td-notch l" />
                            <span className="td-notch r" />
                          </div>

                          {/* Tear-off Action Stub (with inline zero-modal 2-step guard for high-impact actions) */}
                          <div className={cn('td-ticket-stub', cardAnim?.ripping && 'ripping')}>
                            {confirmKind === 'primary' ? (
                              <>
                                <button
                                  type="button"
                                  disabled={busy || !activeConfirm?.prepared}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    const ready = activeConfirm?.prepared
                                    if (!ready) return
                                    clearConfirm()
                                    void executePrimary(item, ready)
                                  }}
                                  className="inline-flex h-[38px] flex-1 items-center justify-center gap-1.5 rounded-full bg-primary px-4 text-[13px] font-semibold text-primary-foreground shadow-sm transition-all hover:opacity-95 disabled:opacity-50"
                                >
                                  <Check className="size-3.5" />
                                  <span>
                                    {busy
                                      ? '处理中…'
                                      : activeConfirm?.loading
                                        ? '校验中…'
                                        : preparedPreview
                                          ? `确认${primaryLabel}`
                                          : '无法确认'}
                                  </span>
                                </button>
                                {hasEditableDraft(item) && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      clearConfirm()
                                      playTodoSound('flip')
                                      setFlipped(true)
                                    }}
                                    className="inline-flex h-[38px] items-center justify-center rounded-full border border-border bg-card px-3 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
                                  >
                                    看草稿
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    clearConfirm()
                                  }}
                                  className="inline-flex h-[38px] items-center justify-center rounded-full border border-border bg-card px-3 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
                                >
                                  取消
                                </button>
                              </>
                            ) : confirmKind === 'dismiss' ? (
                              <>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    clearConfirm()
                                    void executeDismiss(item)
                                  }}
                                  className="inline-flex h-[38px] flex-1 items-center justify-center rounded-full bg-destructive px-4 text-[13px] font-medium text-white transition-opacity hover:opacity-90"
                                >
                                  确认撕掉（以后不再提醒）
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    clearConfirm()
                                  }}
                                  className="inline-flex h-[38px] items-center justify-center rounded-full border border-border bg-card px-3.5 text-[12.5px] text-muted-foreground hover:bg-accent hover:text-foreground"
                                >
                                  取消
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  disabled={busy || !isCenter}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    if (needsPrimaryConfirm(item)) {
                                      void armPrimaryConfirm(item)
                                    } else {
                                      void executePrimary(item)
                                    }
                                  }}
                                  className="inline-flex h-[38px] flex-1 items-center justify-center gap-1.5 rounded-full bg-primary px-4 text-[13.5px] font-medium text-primary-foreground shadow-sm transition-all hover:-translate-y-px hover:opacity-95 disabled:opacity-60"
                                >
                                  <span>{primaryLabel}</span>
                                </button>

                                {isCenter &&
                                  item.status === 'due' &&
                                  isCheckableItem(item) &&
                                  item.action.kind !== 'none' && (
                                    <button
                                      type="button"
                                      disabled={busy || isScanning}
                                      title="先核实代码是否已清理"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        void executeSingleCheck(item)
                                      }}
                                      className="inline-flex h-[38px] items-center justify-center rounded-full border border-border bg-card px-3 text-[12.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                    >
                                      <RefreshCw className={cn('size-3.5', isScanning && 'animate-spin')} />
                                    </button>
                                  )}

                                <button
                                  type="button"
                                  disabled={busy || !isCenter}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    if (item.status === 'proposed') {
                                      void executeDismiss(item)
                                    } else {
                                      armDismissConfirm(item.id)
                                    }
                                  }}
                                  className="inline-flex h-[38px] items-center justify-center rounded-full border border-border bg-card px-3.5 text-[12.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                >
                                  {item.status === 'proposed' ? '不用' : '撕掉'}
                                </button>
                              </>
                            )}
                          </div>
                        </div>

                        {/* BACK FACE (Code snippet + editable draft + exact reschedule) */}
                        <div className="td-ticket-face td-ticket-back">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-[12.5px] font-semibold text-foreground">{item.title}</span>
                            <div className="flex items-center gap-1.5">
                              {item.ref?.url && (
                                <a
                                  href={item.ref.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  title="打开链接"
                                  className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground"
                                >
                                  <ExternalLink className="size-3" />
                                </a>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  playTodoSound('flip')
                                  setFlipped(false)
                                }}
                                className="rounded-full px-2 py-0.5 text-[11.5px] text-muted-foreground hover:bg-secondary hover:text-foreground"
                              >
                                翻回
                              </button>
                            </div>
                          </div>

                          {item.ref?.codeSnippet && (
                            <pre
                              className="scroll-thin m-0 max-h-[62px] overflow-auto rounded-[9px] px-2.5 py-2 font-mono text-[11px] leading-[1.48] text-muted-foreground"
                              style={{ background: 'var(--td-code-bg)' }}
                            >
                              {item.ref.codeSnippet}
                            </pre>
                          )}

                          {hasEditableDraft(item) ? (
                            <textarea
                              value={draftValue}
                              onChange={(e) => setDraftEdits((prev) => ({ ...prev, [item.id]: e.target.value }))}
                              onBlur={() => {
                                if (draftEdits[item.id] !== undefined) {
                                  void updateTodoDraft(item.id, draftEdits[item.id])
                                }
                              }}
                              placeholder="编辑要发送的提醒内容…"
                              className="min-h-0 flex-1 resize-none rounded-[9px] border border-border bg-card px-2.5 py-2 text-[12px] leading-[1.5] text-foreground outline-none focus:border-primary"
                            />
                          ) : (
                            <div className="flex flex-1 flex-col justify-center rounded-[9px] border border-dashed border-border px-3 py-2 text-[12px] text-muted-foreground">
                              <div>{item.summary || codeLocOf(item)}</div>
                              {item.check.kind !== 'none' && item.check.lastMessage && (
                                <div className="mt-1 text-[11.5px] text-foreground/80">
                                  最近核实：{item.check.lastMessage}
                                </div>
                              )}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void executeSnooze(item, { days: 7 }, '挪到下周再看')}
                              className="h-6 rounded-full border border-border bg-card px-2.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              下周
                            </button>
                            <button
                              type="button"
                              onClick={() => void executeSnooze(item, { days: 30 }, '挪到下个月再看')}
                              className="h-6 rounded-full border border-border bg-card px-2.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              下月
                            </button>
                            <button
                              type="button"
                              onClick={() => void executeSnooze(item, { days: 90 }, '挪到下季度再看')}
                              className="h-6 rounded-full border border-border bg-card px-2.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              下季
                            </button>
                            <button
                              type="button"
                              onClick={() => openDatePicker(item)}
                              className="h-6 rounded-full border border-border bg-card px-2.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              选日期…
                            </button>
                            {item.status === 'due' && (
                              <button
                                type="button"
                                onClick={() => {
                                  playTodoSound('stamp')
                                  setFlipped(false)
                                  pulseTab('done', true)
                                  void completeTodo(item.id, '已完成')
                                }}
                                className="ml-auto h-6 rounded-full bg-secondary px-2.5 text-[11px] font-medium text-foreground hover:bg-accent"
                              >
                                直接完成
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>

              {/* Clean minimalist stepper (no misleading side labels beside < / >) */}
              <div className="flex items-center justify-center gap-2 text-[12px] text-muted-foreground/75 select-none">
                {nowFiltered.length > 1 && (
                  <button
                    type="button"
                    aria-label="上一张"
                    onClick={() => stepCard(-1)}
                    className="inline-flex size-[26px] items-center justify-center rounded-full border border-border bg-card text-muted-foreground transition-colors hover:border-primary hover:text-primary"
                  >
                    <ChevronLeft className="size-3.5" />
                  </button>
                )}
                <span className="min-w-[44px] text-center text-[12px] tabular-nums text-muted-foreground">
                  {safeIndex + 1} / {nowFiltered.length}
                </span>
                {nowFiltered.length > 1 && (
                  <button
                    type="button"
                    aria-label="下一张"
                    onClick={() => stepCard(1)}
                    className="inline-flex size-[26px] items-center justify-center rounded-full border border-border bg-card text-muted-foreground transition-colors hover:border-primary hover:text-primary"
                  >
                    <ChevronRight className="size-3.5" />
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* ================================================================
          TAB 2: 稍后提醒 — Logarithmic Multi-Year Time Horizon Buckets
         ================================================================ */}
      {shelf === 'later' && (
        <div className="td-fade-in flex min-h-0 flex-1 flex-col gap-3 px-7 pt-1">
          {/* Quick bucket jump pills */}
          {laterItems.length > 0 && (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {HORIZON_BUCKETS.filter((b) => bucketMap[b.key].length > 0).map((b) => (
                <button
                  key={b.key}
                  type="button"
                  onClick={() => bucketRefs.current[b.key]?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                  className="inline-flex h-[26px] items-center gap-1.5 rounded-full border border-border bg-card px-2.5 text-[12px] text-muted-foreground transition-colors hover:border-primary hover:text-foreground"
                >
                  <span>{b.name}</span>
                  <span className="text-[11px] opacity-65 tabular-nums">{bucketMap[b.key].length}</span>
                </button>
              ))}
            </div>
          )}

          {laterItems.length === 0 ? (
            <div className="flex flex-1 items-center justify-center text-[13px] text-muted-foreground">
              暂无稍后提醒
            </div>
          ) : (
            <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-0.5 pt-0.5 pb-8">
              {HORIZON_BUCKETS.map((b) => {
                const list = bucketMap[b.key]
                const isEmpty = list.length === 0
                // Normally hide empty buckets; reveal them smoothly while dragging!
                if (isEmpty && !draggingLaterId) return null

                return (
                  <div
                    key={b.key}
                    ref={(el) => {
                      bucketRefs.current[b.key] = el
                    }}
                    onDragOver={(e) => {
                      if (!draggingLaterId) return
                      e.preventDefault()
                      setDragOverBucket(b.key)
                    }}
                    onDragLeave={(e) => {
                      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
                      if (dragOverBucket === b.key) setDragOverBucket(null)
                    }}
                    onDrop={(e) => {
                      e.preventDefault()
                      const id = draggingLaterId
                      setDraggingLaterId(null)
                      setDragOverBucket(null)
                      setDragOverNowTab(false)
                      if (id) {
                        playTodoSound('tick')
                        const ts = targetTimestampForBucket(b.key)
                        void snoozeTodo(id, { remindAt: ts }, `改到${b.name}提醒`)
                      }
                    }}
                    className={cn(
                      'td-time-bucket',
                      b.far && 'far',
                      isEmpty && 'empty-drop',
                      dragOverBucket === b.key && 'drag-over',
                    )}
                  >
                    <div className="flex flex-col gap-0.5 border-r border-dashed border-border pr-2.5">
                      <div className="flex items-center gap-2 text-[14px] font-semibold text-foreground">
                        <span
                          className="size-[7px] rounded-full"
                          style={{ background: b.far ? 'var(--td-subtle)' : 'var(--primary)' }}
                        />
                        <span>{b.name}</span>
                      </div>
                      <div className="pl-3.5 text-[11px] text-muted-foreground/75">{bucketSubtitle(b.key)}</div>
                    </div>

                    <div className="grid grid-cols-[repeat(auto-fill,minmax(215px,1fr))] content-start gap-2.5">
                      {list.map((it) => (
                        <div
                          key={it.id}
                          draggable
                          onDragStart={(e) => {
                            setDraggingLaterId(it.id)
                            e.dataTransfer.effectAllowed = 'move'
                            e.dataTransfer.setData('text/plain', it.id)
                          }}
                          onDragEnd={() => {
                            setDraggingLaterId(null)
                            setDragOverBucket(null)
                            setDragOverNowTab(false)
                          }}
                          className="group flex cursor-grab flex-col gap-2 rounded-[12px] border border-border bg-background px-3 py-2.5 transition-all select-none hover:-translate-y-0.5 hover:border-primary/45 hover:shadow-sm active:cursor-grabbing"
                        >
                          <div className="flex items-center justify-between gap-1.5 text-[11.5px] text-muted-foreground">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span
                                className="inline-flex size-[19px] shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-primary"
                                style={{ background: 'var(--td-primary-soft)' }}
                              >
                                {avatarChar(it)}
                              </span>
                              <span className="truncate">{it.who?.name || it.origin.label}</span>
                            </span>
                            <button
                              type="button"
                              title="修改提醒日期"
                              onClick={() => openDatePicker(it)}
                              className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                            >
                              {formatShortDate(it.schedule.remindAt)}
                            </button>
                          </div>

                          <div className="flex items-end justify-between gap-2">
                            <div className="line-clamp-2 text-[13px] font-medium leading-[1.38] text-foreground">
                              {it.title}
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                playTodoSound('stamp')
                                pulseTab('now')
                                void pullTodoNow(it.id)
                              }}
                              className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium text-primary opacity-0 transition-opacity group-hover:opacity-100"
                              style={{ background: 'var(--td-primary-soft)' }}
                            >
                              提前
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* ================================================================
          TAB 3: 已完成 — Collapsible Monthly/Yearly Stamped Stub Wall
         ================================================================ */}
      {shelf === 'done' && (
        <div className="td-fade-in flex min-h-0 flex-1 flex-col gap-3.5 px-7 pt-1">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-1.5">
              {(
                [
                  ['all', '全部'],
                  ['auto', '自动'],
                  ['manual', '手动'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setDoneFilter(key)}
                  className={cn(
                    'h-[26px] rounded-full border border-transparent px-2.5 text-[12px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground',
                    doneFilter === key && 'border-border bg-card font-medium text-foreground',
                  )}
                >
                  {label}
                </button>
              ))}
              {autoResolvedCount > 0 && (
                <span
                  className="ml-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                  style={{ background: 'var(--td-success-soft)', color: 'var(--success)' }}
                >
                  自动消掉 {autoResolvedCount}
                </span>
              )}
            </div>

            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground/70" />
              <input
                type="search"
                value={doneSearch}
                onChange={(e) => setDoneSearch(e.target.value)}
                placeholder="搜索已完成…"
                className="h-7 w-[184px] rounded-full border border-border bg-card pr-3 pl-7 text-[12px] text-foreground outline-none focus:border-primary"
              />
            </div>
          </div>

          {doneChapters.length === 0 ? (
            <div className="flex flex-1 items-center justify-center text-[13px] text-muted-foreground">
              暂无已完成记录
            </div>
          ) : (
            <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-0.5 pt-0.5 pb-10">
              {doneChapters.map((chapter) => {
                const searching = doneSearch.trim().length > 0
                const isOpen = searching || (openChapters[chapter.monthKey] ?? chapter.monthKey === defaultOpenMonth)
                const limit = chapterLimits[chapter.monthKey] ?? CHAPTER_PAGE_SIZE
                const shown = chapter.items.slice(0, limit)
                const remaining = chapter.items.length - shown.length
                const autoPct = chapter.items.length ? Math.round((chapter.autoCount / chapter.items.length) * 100) : 0

                return (
                  <section key={chapter.monthKey} className="flex flex-col gap-3.5">
                    <button
                      type="button"
                      onClick={() => setOpenChapters((prev) => ({ ...prev, [chapter.monthKey]: !isOpen }))}
                      className="flex w-full items-center justify-between gap-3 rounded-[12px] border border-border bg-card px-3.5 py-2.5 text-left transition-colors hover:bg-secondary"
                    >
                      <div className="flex items-center gap-2">
                        {isOpen ? (
                          <ChevronDown className="size-3.5 text-muted-foreground" />
                        ) : (
                          <ChevronRight className="size-3.5 text-muted-foreground" />
                        )}
                        <span className="text-[13.5px] font-semibold text-foreground">{chapter.heading}</span>
                        <span className="text-[12px] tabular-nums text-muted-foreground">{chapter.items.length}</span>
                      </div>
                      <div className="flex items-center gap-2.5">
                        {chapter.autoCount > 0 && (
                          <span className="text-[11.5px]" style={{ color: 'var(--success)' }}>
                            自动 {chapter.autoCount}
                          </span>
                        )}
                        <div
                          className="h-[5px] w-[84px] overflow-hidden rounded-full"
                          style={{ background: 'var(--td-primary-soft)' }}
                        >
                          <div
                            className="h-full rounded-full"
                            style={{ width: `${autoPct}%`, background: 'var(--success)' }}
                          />
                        </div>
                      </div>
                    </button>

                    {isOpen && (
                      <>
                        <div className="grid grid-cols-[repeat(auto-fill,minmax(224px,1fr))] items-start gap-x-4 gap-y-5 px-0.5 pb-1.5">
                          {shown.map((it, idx) => {
                            const isAuto = it.status === 'auto_resolved'
                            const seal = it.resolution?.seal || (isAuto ? '已自清' : '已完成')
                            const tiltClass = ['t1', 't2', 't3', 't4'][idx % 4]
                            return (
                              <div key={it.id} className={cn('td-kept-stub group', tiltClass)}>
                                <div
                                  className={cn('td-kept-stamp', isAuto ? 'auto' : seal === '已完成' ? 'muted' : '')}
                                >
                                  <span>{seal}</span>
                                </div>

                                <div className="flex items-center gap-1.5 pr-[52px] text-[11.5px] text-muted-foreground">
                                  <span
                                    className="inline-flex size-[18px] shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-primary"
                                    style={{ background: 'var(--td-primary-soft)' }}
                                  >
                                    {avatarChar(it)}
                                  </span>
                                  <span className="truncate">{it.who?.name || it.origin.label}</span>
                                </div>

                                <div className="pr-[50px] text-[13.5px] font-semibold leading-[1.35] text-foreground">
                                  {it.title}
                                </div>

                                {it.resolution?.note && (
                                  <div className="line-clamp-1 text-[11.5px] text-muted-foreground">
                                    {it.resolution.note}
                                  </div>
                                )}

                                <div className="flex items-center justify-between border-t border-dashed border-border pt-1.5 text-[11.5px] text-muted-foreground/75">
                                  <span className="font-mono">{formatShortDate(it.completedAt ?? it.updatedAt)}</span>
                                  <button
                                    type="button"
                                    title="重新打开"
                                    aria-label="重新打开"
                                    onClick={() => {
                                      playTodoSound('tick')
                                      pulseTab('now')
                                      void reopenTodo(it.id)
                                    }}
                                    className="inline-flex size-[22px] items-center justify-center rounded-full text-muted-foreground opacity-0 transition-all group-hover:opacity-100 hover:bg-secondary hover:text-foreground"
                                  >
                                    <RotateCcw className="size-3" />
                                  </button>
                                </div>
                              </div>
                            )
                          })}
                        </div>

                        {remaining > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setChapterLimits((prev) => ({
                                ...prev,
                                [chapter.monthKey]: limit + CHAPTER_PAGE_SIZE,
                              }))
                            }
                            className="self-center rounded-full border border-border bg-card px-3.5 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                          >
                            展开其余 {remaining}
                          </button>
                        )}
                      </>
                    )}
                  </section>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Exact Date Picker Modal */}
      {dateModalId && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDateModalId(null)
          }}
          className="absolute inset-0 z-50 flex items-center justify-center backdrop-blur-[5px]"
          style={{ background: 'color-mix(in srgb, var(--background) 74%, transparent)' }}
        >
          <div className="flex w-[320px] flex-col gap-3 rounded-2xl border border-border bg-card p-4 shadow-xl">
            <strong className="text-[14px] text-foreground">提醒时间</strong>
            <div className="flex flex-wrap gap-1.5">
              {HORIZON_BUCKETS.map((b) => (
                <button
                  key={b.key}
                  type="button"
                  onClick={() => void applyPresetBucket(b.key)}
                  className="h-6 rounded-full border border-border bg-background px-2.5 text-[11.5px] text-muted-foreground hover:border-primary hover:text-foreground"
                >
                  {b.name}
                </button>
              ))}
            </div>
            <input
              type="date"
              value={dateInput}
              onChange={(e) => setDateInput(e.target.value)}
              className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-[13px] text-foreground outline-none focus:border-primary"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDateModalId(null)}
                className="h-7 rounded-full border border-border bg-card px-3 text-[12px] text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void applyExactDate()}
                className="h-7 rounded-full bg-primary px-3.5 text-[12px] font-medium text-primary-foreground hover:opacity-90"
              >
                确定
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Global Undo Bar (⌘Z) */}
      {undoEntry && (
        <div className="td-fade-in fixed bottom-5 left-1/2 z-50 inline-flex h-[34px] -translate-x-1/2 items-center gap-2.5 rounded-full bg-foreground px-3.5 text-[12.5px] text-background shadow-lg">
          <span>{undoEntry.label}</span>
          <button
            type="button"
            onClick={() => {
              playTodoSound('tick')
              void undoLastTodo()
            }}
            className="font-semibold text-[#f0ad63] hover:underline"
          >
            撤销 ⌘Z
          </button>
        </div>
      )}
    </div>
  )
}

registerPage({
  id: 'todos',
  label: 'Todos',
  icon: <ListTodo />,
  component: TodosPage,
  sidebarOrder: 5,
})

registerCommands([
  {
    id: 'page.todos',
    label: 'Todos',
    group: 'Navigation',
    when: () => useTodos.getState().enabled,
    run: () => showPage('todos'),
  },
])
