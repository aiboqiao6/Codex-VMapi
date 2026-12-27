import {
  Archive,
  BellRing,
  Bot,
  Magnet,
  Network,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  TextQuote,
  type LucideIcon,
} from 'lucide-react'

export const SETTINGS_TABS = [
  ['accounts', '账号与测试'],
  ['quota-protection', '额度保护'],
  ['sticky', '会话绑定'],
  ['openai', 'OAuth 准入与配额'],
  ['requests', '请求与报错'],
  ['system-prompt', '系统提示词'],
  ['logs', '日志'],
  ['notify', '通知'],
  ['socks5', '代理网络'],
  ['backup', '备份'],
] as const

export type SettingsTabId = (typeof SETTINGS_TABS)[number][0]

/**
 * 设置页左侧分组导航。id 必须来自 SETTINGS_TABS（类型层面约束），
 * 分组只改呈现顺序，不改路由与合法 tab 集合。每个 tab 只出现一次。
 */
export const SETTINGS_NAV_GROUPS: {
  label: string
  items: { id: SettingsTabId; icon: LucideIcon }[]
}[] = [
  {
    label: '调度',
    items: [
      { id: 'accounts', icon: Bot },
      { id: 'quota-protection', icon: ShieldCheck },
      { id: 'sticky', icon: Magnet },
      { id: 'openai', icon: Bot },
      { id: 'requests', icon: SlidersHorizontal },
      { id: 'system-prompt', icon: TextQuote },
    ],
  },
  {
    label: '网络',
    items: [{ id: 'socks5', icon: Network }],
  },
  {
    label: '运维',
    items: [
      { id: 'notify', icon: BellRing },
      { id: 'logs', icon: ScrollText },
      { id: 'backup', icon: Archive },
    ],
  },
]

export const SETTINGS_TAB_LABELS = Object.fromEntries(SETTINGS_TABS) as Record<
  SettingsTabId,
  string
>

export function settingsTabId(tab: string | undefined): SettingsTabId {
  return SETTINGS_TABS.some((item) => item[0] === tab)
    ? (tab as SettingsTabId)
    : 'accounts'
}

export const SETTINGS_NAV_ITEMS = SETTINGS_NAV_GROUPS.flatMap(
  (group) => group.items
)
