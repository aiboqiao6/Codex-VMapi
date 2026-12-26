import crypto from 'node:crypto'
import { parseDocument } from 'yaml'
import { normalizeSocksHost } from './socks-address.mjs'
import { normalizeProxyImportText } from './proxy-import-format.mjs'

export const PROXY_YAML_MAX_BYTES = 1024 * 1024
export const PROXY_YAML_MAX_NODES = 128
const TYPES = new Set(['socks5', 'http', 'vless', 'vmess', 'trojan', 'ss'])
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype', 'dialer-proxy', 'interface-name', 'routing-mark'])
// Only outbound options are passed to the core. Never load an uploaded config as a core config.
const OPTIONS = new Set([
  'name',
  'type',
  'server',
  'port',
  'username',
  'password',
  'uuid',
  'alterId',
  'cipher',
  'tls',
  'skip-cert-verify',
  'servername',
  'sni',
  'client-fingerprint',
  'fingerprint',
  'flow',
  'network',
  'reality-opts',
  'ws-opts',
  'grpc-opts',
  'http-opts',
  'h2-opts',
  'alpn',
  'packet-encoding',
  'udp',
  'tfo',
  'ip-version',
  'plugin',
  'plugin-opts',
])

export function yamlProxyError(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status })
}

function invalid(message = 'YAML 代理配置无效，请检查 proxies 节点列表') {
  return yamlProxyError('invalid_proxy_yaml', message)
}

function inspectTree(value, ancestors = new Set(), depth = 0) {
  if (!value || typeof value !== 'object') return
  if (depth > 16 || ancestors.has(value)) throw invalid('YAML 嵌套过深或包含循环引用')
  ancestors.add(value)
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN.has(key)) throw invalid('YAML 包含不允许的配置字段')
    inspectTree(child, ancestors, depth + 1)
  }
  ancestors.delete(value)
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, stable(value[k])]),
    )
  return value
}

export function nativeNodeIdentity(node) {
  const { name: _name, ...options } = node
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(stable(options)))
    .digest('hex')
}

function selectedNodeIndexes(nodes, selectedIndexes) {
  if (selectedIndexes == null) return nodes.map((_, index) => index)
  if (!Array.isArray(selectedIndexes)) {
    throw yamlProxyError('invalid_proxy_selection', '导入节点选择无效，请返回面板重新勾选')
  }
  const indexes = [...new Set(selectedIndexes)]
  if (!indexes.length) throw yamlProxyError('no_yaml_nodes_selected', '请至少选择一个要导入的节点')
  for (const index of indexes) {
    if (!Number.isInteger(index) || index < 0 || index >= nodes.length) {
      throw yamlProxyError('invalid_proxy_selection', '导入节点选择已变化，请刷新节点列表后重试')
    }
  }
  return indexes
}

export function parseProxyYaml(text, { selectedIndexes } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw invalid('请选择非空的 YAML 文件')
  if (Buffer.byteLength(text, 'utf8') > PROXY_YAML_MAX_BYTES) throw invalid('YAML 文件不能超过 1 MiB')
  text = normalizeProxyImportText(text)
  let source
  try {
    const doc = parseDocument(text, { merge: true, uniqueKeys: true, prettyErrors: false, customTags: [] })
    if (doc.errors.length || doc.warnings.length) throw invalid()
    source = doc.toJS({ maxAliasCount: PROXY_YAML_MAX_NODES })
  } catch {
    // Parser errors contain source excerpts, which may include UUIDs/passwords.
    throw invalid()
  }
  const nodes = Array.isArray(source) ? source : source?.proxies || (source?.type && source?.server ? [source] : null)
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > PROXY_YAML_MAX_NODES) {
    throw invalid(`YAML 必须包含 1–${PROXY_YAML_MAX_NODES} 条 proxies 节点`)
  }
  inspectTree(nodes)
  return selectedNodeIndexes(nodes, selectedIndexes).map((index) => {
    const value = nodes[index]
    const fail = () => invalid(`第 ${index + 1} 个节点无效，请检查协议、名称、地址、端口及认证字段`)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail()
    const node = Object.fromEntries(Object.entries(value).filter(([k]) => OPTIONS.has(k)))
    if (typeof node.name !== 'string' || !node.name.trim() || node.name.length > 64) throw fail()
    if (!TYPES.has(node.type))
      throw invalid(`第 ${index + 1} 个节点协议不支持；支持 SOCKS5、HTTP、VLESS、VMess、Trojan、SS`)
    if (typeof node.server !== 'string' || !normalizeSocksHost(node.server)) throw fail()
    if (
      !['number', 'string'].includes(typeof node.port) ||
      !/^\d+$/.test(String(node.port)) ||
      Number(node.port) < 1 ||
      Number(node.port) > 65535
    )
      throw fail()
    node.server = normalizeSocksHost(node.server)
    node.port = Number(node.port)
    node.name = node.name.trim()
    for (const key of ['username', 'password', 'uuid', 'flow', 'servername', 'sni', 'network', 'cipher']) {
      if (node[key] != null && typeof node[key] !== 'string') throw fail()
    }
    for (const key of ['tls', 'skip-cert-verify', 'udp', 'tfo']) {
      if (node[key] != null && typeof node[key] !== 'boolean') throw fail()
    }
    if (
      ['vless', 'vmess'].includes(node.type) &&
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(node.uuid || '')
    )
      throw fail()
    if (['trojan', 'ss'].includes(node.type) && !node.password) throw fail()
    if (node.type === 'ss' && !node.cipher) throw fail()
    if (['socks5', 'http'].includes(node.type) && node.password && !node.username) throw fail()
    if (node.type === 'socks5' && Buffer.byteLength(node.username || '') > 255) throw fail()
    if (node.type === 'socks5' && Buffer.byteLength(node.password || '') > 255) throw fail()
    if (node['reality-opts']) {
      const reality = node['reality-opts']
      if (
        node.type !== 'vless' ||
        node.tls !== true ||
        !reality ||
        typeof reality !== 'object' ||
        !/^[A-Za-z0-9_-]{43}=?$/.test(reality['public-key'] || '') ||
        !/^(?:[0-9a-fA-F]{2}){0,8}$/.test(reality['short-id'] || '')
      )
        throw fail()
    }
    // Plain remote SOCKS stays direct; TLS SOCKS needs the independent core.
    const direct = node.type === 'socks5' && !node.tls
    return { node, direct, identity: nativeNodeIdentity(node) }
  })
}
