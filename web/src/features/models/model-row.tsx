import { useState } from 'react'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { ModelVendorIcon } from '@/components/model-vendor-icon'
import { catalogFacts, type ModelEntry, type ModelParams, type ModelPolicy, type Pass1mMode } from './policy'
import { OpenaiCapabilityFacts, OpenaiCardMetrics } from './openai-model-parts'

type Props = {
  model: ModelEntry
  live: boolean
  pol: ModelPolicy
  open: boolean
  platform: 'openai' | 'anthropic'
  onToggleOpen: () => void
  onToggleEnabled: (on: boolean) => void
  onModel: (fn: (rec: Omit<ModelEntry, 'id'>) => void) => void
  onParam: (key: keyof ModelParams, value: string | number) => void
  onPass1m: (mode: Pass1mMode) => void
}

export function ModelRow({ model, live, open, onToggleOpen, onToggleEnabled, onModel }: Props) {
  const facts = catalogFacts(model)
  const [alias, setAlias] = useState('')
  return (
    <section className="space-y-3 rounded-xl border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <Button variant="ghost" className="h-auto min-w-0 justify-start gap-2 p-0 text-left" onClick={onToggleOpen}>
          <ModelVendorIcon modelId={model.id} className="size-5" />
          <span className="min-w-0">
            <span className="block truncate font-medium">{model.display_name || model.id}</span>
            <span className="block truncate font-mono text-xs text-muted-foreground">{model.id}</span>
          </span>
        </Button>
        <Switch aria-label={`启用 ${model.id}`} checked={model.enabled !== false} onCheckedChange={onToggleEnabled} />
      </div>
      <Badge variant={live ? 'secondary' : 'outline'}>{live ? '对外可见' : '未进入目录'}</Badge>
      <OpenaiCardMetrics facts={facts} />
      {open ? (
        <div className="space-y-3 border-t pt-3">
          <dl className="grid gap-2">
            <OpenaiCapabilityFacts facts={facts} live={live} />
          </dl>
          <Label htmlFor={`alias-${model.id}`}>别名</Label>
          <Input
            id={`alias-${model.id}`}
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
            placeholder="输入别名后添加"
          />
          <Button
            size="sm"
            disabled={!alias.trim()}
            onClick={() => {
              const next = alias.trim()
              onModel((rec) => {
                rec.aliases = [...new Set([...(rec.aliases || []), next])]
              })
              setAlias('')
            }}
          >
            添加别名
          </Button>
          <div className="flex flex-wrap gap-2">
            {(model.aliases || []).map((name) => (
              <Button
                key={name}
                size="sm"
                variant="outline"
                onClick={() =>
                  onModel((rec) => {
                    rec.aliases = (rec.aliases || []).filter((x) => x !== name)
                  })
                }
              >
                {name} ×
              </Button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  )
}
