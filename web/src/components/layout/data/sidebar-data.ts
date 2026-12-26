import {
  Cable,
  ContactRound,
  ChartColumn,
  KeyRound,
  LayoutDashboard,
  ScrollText,
  Server,
  Settings,
} from 'lucide-react'
import type { NavGroup, NavItem, SidebarData } from '../types'

// 监控组对应 claude-code-hub 的 仪表盘 / 使用记录：
// 总览看集群健康，统计看趋势与排行，日志看逐条请求。账号限额在虚拟机列表的用量窗口。
const ALL_GROUPS: NavGroup[] = [
  {
    title: '监控',
    items: [
      { title: '总览', url: '/overview', icon: LayoutDashboard },
      { title: '统计', url: '/statistics', icon: ChartColumn },
      { title: '日志', url: '/logs', icon: ScrollText },
    ],
  },
  {
    title: '资源',
    items: [
      { title: '账号', url: '/vm', icon: Server },
      { title: '账号卡密管理', url: '/account-cards', icon: ContactRound },
      { title: '代理', url: '/proxies', icon: Cable },
    ],
  },
  {
    title: '协议',
    items: [{ title: '密钥', url: '/keys', icon: KeyRound }],
  },
  {
    title: '系统',
    items: [{ title: '设置', url: '/settings', icon: Settings }],
  },
]

function itemView(item: NavItem): string {
  if (item.url) return String(item.url).replace(/^\//, '')
  return item.title
}

export function navGroupsFor(views?: string[] | null): NavGroup[] {
  if (views == null) return ALL_GROUPS
  const allow = new Set(views.map((v) => String(v).trim()).filter(Boolean))
  if (allow.size === 0) return []
  return ALL_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => {
      const key = itemView(item)
      return allow.has(key) || allow.has(`/${key}`)
    }),
  })).filter((group) => group.items.length > 0)
}

export const sidebarData: SidebarData = {
  user: {
    name: 'admin',
    email: 'admin',
    avatar: '',
  },
  teams: [
    {
      name: 'Codex-VMapi',
      logo: LayoutDashboard,
      plan: 'Console API',
    },
  ],
  navGroups: ALL_GROUPS,
}
