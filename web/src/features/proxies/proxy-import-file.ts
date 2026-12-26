import { parseDocument } from 'yaml'
import {
  detectProxyImportFormat,
  normalizeProxyImportText,
} from '../../../../src/lib/vm/proxy-import-format.mjs'

const MAX_YAML_BYTES = 1024 * 1024

export type ProxyYamlNode = {
  index: number
  name: string
  protocol: string
  server: string
}

function proxyYamlNodeValues(raw: string): unknown[] {
  const text = normalizeProxyImportText(raw)
  try {
    const doc = parseDocument(text, {
      merge: true,
      uniqueKeys: true,
      prettyErrors: false,
    })
    if (doc.errors.length || doc.warnings.length) return []
    const value: unknown = doc.toJS({ maxAliasCount: 128 })
    const record =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null
    const nodes = Array.isArray(value)
      ? value
      : record?.proxies || (record?.type && record?.server ? [record] : [])
    return Array.isArray(nodes) ? nodes : []
  } catch {
    return []
  }
}

/** Importable node identity is its YAML position; names are not unique. */
export function proxyYamlNodes(raw: string): ProxyYamlNode[] {
  return proxyYamlNodeValues(raw).map((value, index) => {
    const node =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {}
    return {
      index,
      name: String(node.name || '').trim() || `未命名节点 ${index + 1}`,
      protocol: String(node.type || '').trim(),
      server: String(node.server || '').trim(),
    }
  })
}

/** Canonical node-only payload also works with already deployed YAML import APIs. */
export function prepareProxyImport(
  raw: string,
  hint?: string
): { text: string; format: 'lines' | 'yaml' } {
  const text = normalizeProxyImportText(raw)
  const format = detectProxyImportFormat(text, hint)
  if (format === 'lines') return { text, format }
  if (new TextEncoder().encode(raw).length > MAX_YAML_BYTES)
    throw new Error('YAML 内容不能超过 1 MiB')
  try {
    const doc = parseDocument(text, {
      merge: true,
      uniqueKeys: true,
      prettyErrors: false,
    })
    if (doc.errors.length || doc.warnings.length) throw new Error()
    const source: unknown = doc.toJS({ maxAliasCount: 128 })
    const record =
      source && typeof source === 'object' && !Array.isArray(source)
        ? (source as Record<string, unknown>)
        : null
    const nodes = Array.isArray(source)
      ? source
      : record?.proxies || (record?.type && record?.server ? [record] : null)
    if (!Array.isArray(nodes) || !nodes.length || nodes.length > 128)
      throw new Error()
    return { text: JSON.stringify({ proxies: nodes }), format }
  } catch {
    throw new Error(
      'YAML 配置无效：请检查语法，并提供 1–128 条代理节点或 proxies 列表'
    )
  }
}

export async function readProxyYamlFile(
  file: Pick<File, 'name' | 'size' | 'text'>
): Promise<string> {
  if (!/\.ya?ml$/i.test(file.name)) throw new Error('请选择 .yaml 或 .yml 文件')
  if (file.size > MAX_YAML_BYTES) throw new Error('YAML 文件不能超过 1 MiB')
  let text: string
  try {
    text = await file.text()
  } catch {
    throw new Error('无法读取 YAML 文件，请重新选择')
  }
  if (!text.trim()) throw new Error('YAML 文件为空')
  return text
}
