import { CircleHelp, ClipboardList, ShieldAlert } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { type Permission, questionsOf } from '@/lib/model'
import { cn } from '@/lib/utils'
import { answerPermission } from '@/store/app'
import { CodeBlock, Markdown } from '../timeline/Markdown'
import { Input } from '@/components/ui/input'

function Card({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-primary/30 bg-card p-4 shadow-sm">
      <div className="mb-3 flex items-center gap-2 text-[13.5px] font-semibold [&_svg]:size-4 [&_svg]:text-primary">
        {icon}
        {title}
      </div>
      {children}
    </div>
  )
}

function Actions({ agentId, permission }: { agentId: string; permission: Permission }) {
  const actions = permission.actions.length
    ? permission.actions
    : [
        { id: '', label: 'Allow', allow: true },
        { id: '', label: 'Deny', allow: false },
      ]
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      {actions.map((action, i) => (
        <Button
          key={`${action.id}-${i}`}
          variant={i === 0 && action.allow ? 'default' : action.allow ? 'secondary' : 'outline'}
          size="sm"
          onClick={() => answerPermission(agentId, permission.id, action.allow, { actionId: action.id || undefined })}
        >
          {action.label || (action.allow ? 'Allow' : 'Deny')}
        </Button>
      ))}
    </div>
  )
}

function Questions({ agentId, permission }: { agentId: string; permission: Permission }) {
  const questions = questionsOf(permission.input) ?? []
  const [chosen, setChosen] = useState<string[][]>(() => questions.map(() => []))
  const [other, setOther] = useState<string[]>(() => questions.map(() => ''))
  const answered = questions.every((_, i) => chosen[i].length > 0 || other[i].trim())

  const pick = (q: number, label: string, multi: boolean) =>
    setChosen((c) =>
      c.map((list, i) =>
        i !== q ? list : multi ? (list.includes(label) ? list.filter((l) => l !== label) : [...list, label]) : [label],
      ),
    )

  const submit = () => {
    const answers: Record<string, string> = {}
    questions.forEach((q, i) => {
      const typed = other[i].trim()
      answers[q.header] = !typed ? chosen[i].join(', ') : q.multi ? [...chosen[i], typed].join(', ') : typed
    })
    answerPermission(agentId, permission.id, true, { updatedInput: { ...(permission.input ?? {}), answers } })
  }

  return (
    <Card icon={<CircleHelp />} title={questions.length > 1 ? 'Questions' : 'A question'}>
      <div className="scroll-thin flex max-h-[420px] flex-col gap-4 overflow-y-auto">
        {questions.map((q, qi) => (
          <div key={qi}>
            <p className="selectable mb-2 text-[13.5px]">{q.question}</p>
            <div className="flex flex-col gap-1.5">
              {q.options.map((o) => {
                const on = chosen[qi].includes(o.label)
                return (
                  <button
                    key={o.label}
                    type="button"
                    onClick={() => pick(qi, o.label, q.multi)}
                    className={cn(
                      'rounded-lg border px-3 py-2 text-left transition-colors',
                      on ? 'border-primary bg-primary/8' : 'hover:bg-accent/60',
                    )}
                  >
                    <div className="text-[13px] font-medium">{o.label}</div>
                    {o.description && <div className="mt-0.5 text-[12px] text-muted-foreground">{o.description}</div>}
                  </button>
                )
              })}
              <Input
                value={other[qi]}
                onChange={(e) => setOther((list) => list.map((v, i) => (i === qi ? e.target.value : v)))}
                placeholder="Something else…"
                className="h-9 rounded-lg border bg-background px-3 text-[13px] outline-none focus:ring-2 focus:ring-ring/40"
              />
            </div>
          </div>
        ))}
      </div>
      <div className="mt-3 flex gap-2">
        <Button variant="ghost" size="sm" disabled={!answered} onClick={submit}>
          Submit
        </Button>
        <Button variant="outline" size="sm" onClick={() => answerPermission(agentId, permission.id, false)}>
          Dismiss
        </Button>
      </div>
    </Card>
  )
}

/** What the agent waits on you for: a tool to run, a plan to approve, questions to answer. */
export function PermissionCard({ agentId, permission }: { agentId: string; permission: Permission }) {
  if (permission.kind === 'question' && questionsOf(permission.input)?.length) {
    return <Questions agentId={agentId} permission={permission} />
  }
  if (permission.kind === 'plan') {
    const plan = typeof permission.input?.plan === 'string' ? permission.input.plan : permission.description
    return (
      <Card icon={<ClipboardList />} title="Plan ready for review">
        <div className="scroll-thin max-h-[360px] overflow-y-auto rounded-lg bg-muted/40 px-4 py-3">
          <Markdown text={plan} />
        </div>
        <Actions agentId={agentId} permission={permission} />
      </Card>
    )
  }
  const command = typeof permission.input?.command === 'string' ? permission.input.command : null
  return (
    <Card icon={<ShieldAlert />} title={permission.title}>
      {command ? (
        <CodeBlock code={command} lang="bash" />
      ) : (
        permission.description && (
          <p className="selectable font-mono text-[12.5px] break-all text-muted-foreground">{permission.description}</p>
        )
      )}
      <Actions agentId={agentId} permission={permission} />
    </Card>
  )
}
