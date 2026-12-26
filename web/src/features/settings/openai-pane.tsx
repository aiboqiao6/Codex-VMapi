import type { OpenAIQuotaPolicy } from '@/types/panel-vm'
import { ShieldCheck, Waypoints } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { SettingRow } from '@/components/setting-row'
import { OpenaiQuotaSection } from './openai-quota-section'
import { PaneSection } from './scheduler-controls'

type Block = Record<string, unknown>
function asBlock(value: unknown): Block {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Block)
    : {}
}

function codexClient(codex: Block, key: string) {
  const clients = asBlock(codex.clients)
  return clients[key] !== 'reject'
}

export function OpenaiPane({
  websocket,
  codex,
  onWebsocketChange,
  onCodexChange,
  saving = false,
  pending = false,
}: {
  websocket: Block
  codex: Block
  onWebsocketChange: (next: Block) => void
  onCodexChange: (next: Block) => void
  saving?: boolean
  pending?: boolean
}) {
  const routeOn = codex.enabled !== false
  const globalWs = asBlock(websocket).enabled !== false
  const gptWs = asBlock(codex.websocket).enabled !== false
  const wsLive = globalWs && gptWs
  const convert = asBlock(codex.convert)
  const quota = asBlock(codex.quota) as Partial<OpenAIQuotaPolicy>
  const responsesOn =
    asBlock(asBlock(codex.protocols)['openai.responses']).enabled !== false

  const update = (patch: Block) => onCodexChange({ ...codex, ...patch })
  const setClient = (key: string, allow: boolean) =>
    update({
      clients: {
        ...asBlock(codex.clients),
        [key]: allow ? 'allow' : 'reject',
      },
    })

  return (
    <div className='space-y-4'>
      <PaneSection
        icon={Waypoints}
        title='推理 WebSocket 入口'
        desc='控制调用方的推理 WebSocket 连接；官方客户端自行管理与上游的传输。'
        aside={
          <Badge variant={wsLive ? 'default' : 'secondary'}>
            {wsLive ? '推理 WS 开' : '仅 HTTP 入口'}
          </Badge>
        }
      >
        <div className='divide-y'>
          <SettingRow
            label='全局推理 WebSocket'
            desc='关闭后拒绝入站推理 WS；HTTP/SSE 入口仍可用，不影响终端或浏览器连接。'
          >
            <Switch
              checked={globalWs}
              disabled={saving}
              onCheckedChange={(enabled) =>
                onWebsocketChange({ ...websocket, enabled })
              }
              aria-label='全局推理 WebSocket'
            />
          </SettingRow>
          <SettingRow
            label='GPT WebSocket'
            desc={
              globalWs
                ? 'GPT 推理 WS 子闸。关闭后拒绝 GPT 入站推理 WS。'
                : '当前值保留。总闸已关，GPT 子闸暂不放行入站 WS。'
            }
          >
            <Switch
              checked={gptWs}
              disabled={saving}
              onCheckedChange={(enabled) =>
                update({
                  websocket: { ...asBlock(codex.websocket), enabled },
                })
              }
              aria-label='GPT WebSocket'
            />
          </SettingRow>
        </div>
      </PaneSection>

      <PaneSection
        icon={ShieldCheck}
        title='协议准入'
        desc={
          routeOn
            ? '谁能调用 GPT，以及 OAuth 推理入口。'
            : '已关：拒绝新的 GPT 请求。'
        }
        aside={
          <Switch
            checked={routeOn}
            disabled={saving}
            onCheckedChange={(enabled) => update({ enabled })}
            aria-label='启用 GPT 路由'
          />
        }
      >
        <div
          className={cn(
            'space-y-6 transition-opacity duration-200',
            !routeOn && 'opacity-55'
          )}
        >
          <section className='min-w-0 space-y-2'>
            <h4 className='text-xs font-medium text-muted-foreground'>
              客户端
            </h4>
            <div className='divide-y'>
              <SettingRow label='官方 Codex 客户端'>
                <Switch
                  checked={codexClient(codex, 'official_codex')}
                  disabled={saving}
                  onCheckedChange={(allow) =>
                    setClient('official_codex', allow)
                  }
                  aria-label='允许官方 Codex 客户端'
                />
              </SettingRow>
              <SettingRow label='OpenAI 兼容客户端'>
                <Switch
                  checked={codexClient(codex, 'openai_compatible')}
                  disabled={saving}
                  onCheckedChange={(allow) =>
                    setClient('openai_compatible', allow)
                  }
                  aria-label='允许 OpenAI 兼容客户端'
                />
              </SettingRow>
            </div>
          </section>
          <section className='min-w-0 space-y-2'>
            <h4 className='text-xs font-medium text-muted-foreground'>入口</h4>
            <div className='divide-y'>
              <SettingRow label='/v1/responses' desc='ChatGPT native。'>
                <Switch
                  checked={responsesOn}
                  disabled={saving}
                  onCheckedChange={(on) =>
                    update({
                      protocols: {
                        ...asBlock(codex.protocols),
                        'openai.responses': { mode: 'native', enabled: on },
                      },
                    })
                  }
                  aria-label='/v1/responses'
                />
              </SettingRow>
              <SettingRow label='Chat 转 Codex Responses'>
                <Switch
                  checked={convert.chat_to_codex !== false}
                  disabled={saving}
                  onCheckedChange={(chat_to_codex) =>
                    update({ convert: { ...convert, chat_to_codex } })
                  }
                  aria-label='Chat 转 Codex Responses'
                />
              </SettingRow>
              <SettingRow label='Completions 转 Codex'>
                <Switch
                  checked={convert.completions_to_codex !== false}
                  disabled={saving}
                  onCheckedChange={(completions_to_codex) =>
                    update({
                      convert: { ...convert, completions_to_codex },
                    })
                  }
                  aria-label='Completions 转 Codex'
                />
              </SettingRow>
            </div>
          </section>
        </div>
      </PaneSection>

      <OpenaiQuotaSection
        quota={quota}
        saving={saving}
        pending={pending}
        onChange={(patch) =>
          update({
            quota: {
              ...asBlock(codex.quota),
              ...patch,
            },
          })
        }
      />
    </div>
  )
}
