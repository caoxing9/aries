// An inset grouped list, as iOS Settings draws one: a section's caption,
// its card of rows (hairlines between them, indented past the inset), a
// note under it; the rows' controls: a switch, a choice from a native menu,
// a segmented control, a stepper.

import { MenuView } from '@react-native-menu/menu'
import { Children, Fragment, isValidElement, type ReactNode } from 'react'
import { Platform, Pressable, Switch, Text, View } from 'react-native'
import { useCSSVariable } from 'uniwind'
import { Icon, type IconProps } from '@/components/Icon'

export function Section({ title, footer, children }: { title?: string; footer?: string; children: ReactNode }) {
  const rows = Children.toArray(children).filter(isValidElement)
  return (
    <View className="mb-6">
      {!!title && <Text className="px-8 pb-1.5 text-xs font-medium text-muted-foreground uppercase">{title}</Text>}
      <View className="mx-4 overflow-hidden rounded-xl bg-card">
        {rows.map((row, i) => (
          <Fragment key={row.key ?? i}>
            {i > 0 && <View className="ml-4 h-px bg-border" />}
            {row}
          </Fragment>
        ))}
      </View>
      {!!footer && <Text className="px-8 pt-1.5 text-xs leading-4 text-muted-foreground">{footer}</Text>}
    </View>
  )
}

type Glyph = Pick<IconProps, 'sf' | 'md'>

/** A row: its title and a hint under it, what goes on its right; pressed, `onPress`. */
export function Row({
  title,
  hint,
  icon,
  danger,
  onPress,
  chevron,
  children,
}: {
  title: string
  hint?: string
  icon?: Glyph
  danger?: boolean
  onPress?: () => void
  chevron?: boolean
  children?: ReactNode
}) {
  const body = (
    <>
      {icon && <Icon sf={icon.sf} md={icon.md} size={18} color={danger ? 'destructive' : 'muted-foreground'} />}
      <View className="flex-1 gap-0.5">
        <Text className={`text-base ${danger ? 'text-destructive' : 'text-foreground'}`} numberOfLines={1}>
          {title}
        </Text>
        {!!hint && <Text className="text-xs leading-4 text-muted-foreground">{hint}</Text>}
      </View>
      {children}
      {chevron && <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" weight="semibold" />}
    </>
  )
  const className = 'min-h-[48px] flex-row items-center gap-3 px-4 py-3'
  if (!onPress) return <View className={className}>{body}</View>
  return (
    <Pressable onPress={onPress} className={`${className} active:bg-accent`} accessibilityRole="button">
      {body}
    </Pressable>
  )
}

/** A row with a switch. */
export function SwitchRow({
  title,
  hint,
  value,
  onChange,
  disabled,
}: {
  title: string
  hint?: string
  value: boolean
  onChange: (on: boolean) => void
  disabled?: boolean
}) {
  const primary = useCSSVariable('--color-primary')
  return (
    <Row title={title} hint={hint}>
      <Switch
        value={value}
        onValueChange={onChange}
        disabled={disabled}
        trackColor={{ true: typeof primary === 'string' ? primary : undefined }}
        // Android tints an on switch's thumb with the theme's accent, not the track's colour: white on it instead.
        thumbColor={Platform.OS === 'android' && value ? '#ffffff' : undefined}
        accessibilityLabel={title}
      />
    </Row>
  )
}

export interface Choice<T extends string> {
  id: T
  label: string
  /** A line under it in the menu. */
  subtitle?: string
}

/**
 * A row whose value is one of `choices`, picked from the system's menu. The menu hangs from the value on the
 * right, as iOS Settings' pull-down buttons do, not from the middle of the row over its title; the whole row
 * opens it.
 */
export function ChoiceRow<T extends string>({
  title,
  hint,
  value,
  choices,
  onChange,
}: {
  title: string
  hint?: string
  value: T
  choices: Choice<T>[]
  onChange: (id: T) => void
}) {
  const current = choices.find((c) => c.id === value)
  const actions = choices.map((c) => ({
    id: c.id,
    title: c.label,
    subtitle: c.subtitle,
    state: c.id === value ? ('on' as const) : ('off' as const),
  }))
  const pick = (id: string) => {
    const picked = choices.find((c) => c.id === id)
    if (picked) onChange(picked.id)
  }
  const shown = (
    <View
      className="max-w-[160px] flex-row items-center gap-1 py-1"
      accessibilityRole="button"
      accessibilityLabel={`${title}: ${current?.label ?? ''}`}
    >
      <Text className="shrink text-base text-muted-foreground" numberOfLines={1}>
        {current?.label ?? ''}
      </Text>
      <Icon sf="chevron.up.chevron.down" md="unfold-more" size={13} color="muted-foreground" />
    </View>
  )
  // Android: the menu wraps the whole row. Its native view takes touches only inside its own bounds (the hit
  // slop iOS's relies on goes through a parent view, which a flattened row may not have), so past the value
  // most of the row would do nothing. Anchored right, its popup still hangs from the value.
  if (Platform.OS === 'android')
    return (
      <MenuView isAnchoredToRight actions={actions} onPressAction={({ nativeEvent }) => pick(nativeEvent.event)}>
        <Row title={title} hint={hint}>
          {shown}
        </Row>
      </MenuView>
    )
  return (
    <Row title={title} hint={hint}>
      <MenuView
        isAnchoredToRight
        preferredMenuElementOrder="fixed"
        // The row's whole width, its height: the value is where the menu shows, not all it takes to open it.
        hitSlop={{ top: 20, bottom: 20, left: 600, right: 16 }}
        actions={actions}
        onPressAction={({ nativeEvent }) => pick(nativeEvent.event)}
      >
        {shown}
      </MenuView>
    </Row>
  )
}

/** A small segmented control. */
export function Segmented<T extends string>({
  value,
  choices,
  onChange,
}: {
  value: T
  choices: Choice<T>[]
  onChange: (id: T) => void
}) {
  return (
    <View className="flex-row rounded-lg bg-secondary p-0.5" accessibilityRole="tablist">
      {choices.map((c) => {
        const on = c.id === value
        return (
          <Pressable
            key={c.id}
            onPress={() => onChange(c.id)}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            className={`flex-1 items-center rounded-md px-3 py-1.5 ${on ? 'bg-card shadow-sm' : 'active:opacity-60'}`}
          >
            <Text
              className={`text-sm ${on ? 'font-semibold text-foreground' : 'text-muted-foreground'}`}
              numberOfLines={1}
            >
              {c.label}
            </Text>
          </Pressable>
        )
      })}
    </View>
  )
}

/** − value +, as iOS's stepper; the value pressed, `onReset`. */
export function Stepper({
  value,
  onMinus,
  onPlus,
  onReset,
  canMinus,
  canPlus,
  labels,
}: {
  value: string
  onMinus: () => void
  onPlus: () => void
  onReset?: () => void
  canMinus: boolean
  canPlus: boolean
  labels: { minus: string; plus: string; reset?: string }
}) {
  return (
    <View className="flex-row items-center rounded-lg bg-secondary">
      <Pressable
        onPress={onMinus}
        disabled={!canMinus}
        accessibilityLabel={labels.minus}
        className={`px-3 py-1.5 ${canMinus ? 'active:opacity-50' : 'opacity-30'}`}
      >
        <Icon sf="minus" md="remove" size={14} weight="semibold" />
      </Pressable>
      <View className="h-4 w-px bg-border" />
      <Pressable
        onPress={onReset}
        disabled={!onReset}
        accessibilityLabel={labels.reset}
        className="min-w-[44px] items-center px-2 py-1.5 active:opacity-50"
      >
        <Text className="font-mono text-sm text-foreground">{value}</Text>
      </Pressable>
      <View className="h-4 w-px bg-border" />
      <Pressable
        onPress={onPlus}
        disabled={!canPlus}
        accessibilityLabel={labels.plus}
        className={`px-3 py-1.5 ${canPlus ? 'active:opacity-50' : 'opacity-30'}`}
      >
        <Icon sf="plus" md="add" size={14} weight="semibold" />
      </Pressable>
    </View>
  )
}

/** A small status dot. */
export function Dot({ tone }: { tone: 'success' | 'warning' | 'destructive' | 'muted' | 'faint' }) {
  const bg =
    tone === 'success'
      ? 'bg-success'
      : tone === 'warning'
        ? 'bg-warning'
        : tone === 'destructive'
          ? 'bg-destructive'
          : tone === 'muted'
            ? 'bg-muted-foreground'
            : 'bg-faint'
  return <View className={`size-2 rounded-full ${bg}`} />
}

/** A small button inside a row ("Clear", "Rename"). */
export function RowButton({
  label,
  onPress,
  danger,
  disabled,
}: {
  label: string
  onPress: () => void
  danger?: boolean
  disabled?: boolean
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      className={`rounded-full bg-secondary px-3 py-1.5 ${disabled ? 'opacity-40' : 'active:opacity-60'}`}
    >
      <Text className={`text-sm font-medium ${danger ? 'text-destructive' : 'text-primary'}`}>{label}</Text>
    </Pressable>
  )
}
