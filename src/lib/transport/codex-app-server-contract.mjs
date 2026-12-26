import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { codexError } from './codex-app-server-rpc.mjs'

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const invalid = (message) => { throw codexError('invalid_request', message, 400) }
const unsupported = (name) => { throw codexError('unsupported_official_client_option', `官方 app-server 无法保留此参数的语义：${name}`, 400) }
const reserved = new Set(['api_tool', 'browser', 'clock', 'collaboration', 'computer', 'container', 'file_search', 'functions', 'image_gen',
  'multi_agent_v1', 'multi_tool_use', 'python', 'python_user_visible', 'submodel_delegator', 'terminal', 'tool_search', 'web'])
const builtinFunctions = new Set(['exec', 'wait', 'exec_command', 'write_stdin', 'shell', 'shell_command', 'apply_patch',
  'view_image', 'update_plan', 'request_user_input', 'request_user_input_async', 'request_permissions', 'request_plugin_install',
  'get_goal', 'create_goal', 'update_goal', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'get_context_remaining', 'new_context', 'send_message_to_user_async', 'spawn_agent', 'send_message', 'followup_task',
  'list_agents', 'interrupt_agent', 'wait_agent', 'js_repl', 'js_repl_reset'])
const nameOf = (v, max = 128) => typeof v === 'string' && /^[a-zA-Z0-9_-]+$/.test(v) && v.length <= max ? v : invalid('工具名称无效')
const mcpReserved = (name) => name === 'mcp' || name.startsWith('mcp__')

/** Allocate aliases without capturing a caller's own client_* names; retain official identifier limits. */
function toolAlias(name, names, max) {
  const prefix = `client_${name}`
  if (prefix.length <= max && !names.has(prefix)) { names.add(prefix); return prefix }
  for (let attempt = 0; ; attempt++) {
    const suffix = createHash('sha256').update(`${name}:${attempt}`).digest('hex').slice(0, 16)
    const alias = `${prefix.slice(0, max - 17)}_${suffix}`
    if (!names.has(alias)) { names.add(alias); return alias }
  }
}
const safeImage = (v) => typeof v === 'string' && /^(https?:\/\/|data:image\/)/i.test(v) ? v : invalid('图片必须使用 HTTP(S) 或 data:image URL')

/** Canonical Responses parts are also used for thread/inject_items history. */
export function audioPart(part) {
  const { audio_url, input_audio, file_id } = part
  if ([audio_url, input_audio, file_id].filter(v => v != null).length !== 1) invalid('请提供唯一的音频来源')
  if (file_id != null) {
    if (typeof file_id !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(file_id)) invalid('音频 file_id 无效')
    return { type: 'input_audio', file_id }
  }
  let url = audio_url
  if (input_audio != null) {
    if (!object(input_audio) || typeof input_audio.data !== 'string' || typeof input_audio.format !== 'string')
      invalid('input_audio 需要 data 和 format')
    const format = input_audio.format.toLowerCase()
    url = 'data:audio/' + (format === 'mp3' ? 'mpeg' : format) + ';base64,' + input_audio.data
  }
  if (typeof url !== 'string' || url.length > 32 * 1024 * 1024 ||
      !/^data:audio\/(?:wav|x-wav|mpeg|mp3|mp4|m4a|aac|ogg|flac|webm);base64,/i.test(url))
    invalid('音频需要内联 data:audio URL 或 file_id')
  const data = url.slice(url.indexOf(',') + 1)
  if (!data || data.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) invalid('音频 Base64 无效')
  return { type: 'input_audio', audio_url: url }
}

/** Keep only controls mapped to the pinned official RPC; never modify messages or tool declarations. */
export function filterAppServerRequest(body) {
  if (!object(body)) invalid('请求必须是对象')
  const filtered = Object.fromEntries(['model', 'input', 'instructions', 'tools', 'service_tier', 'previous_response_id']
    .filter((key) => Object.hasOwn(body, key)).map((key) => [key, body[key]]))
  if (['auto', 'none'].includes(body.tool_choice)) filtered.tool_choice = body.tool_choice
  if (body.reasoning != null) filtered.reasoning = object(body.reasoning)
    ? Object.fromEntries(['effort', 'summary'].filter((key) => Object.hasOwn(body.reasoning, key)).map((key) => [key, body.reasoning[key]]))
    : body.reasoning
  if (body.text?.format?.type === 'json_schema') filtered.text = { format: { type: 'json_schema', schema: body.text.format.schema } }
  return filtered
}

/** Ordered historical blocks are revisions; contradictory definitions within one block remain ambiguous. */
function mergeDynamicDeclarations(batches) {
  const merged = [], namespaces = new Map(), tools = new Map()
  const append = (tool, namespace, target, revision) => {
    if (!object(tool) || !['function', 'custom'].includes(tool.type)) unsupported('tools.type')
    const name = nameOf(tool.name), key = `${namespace || ''}/${name}`
    const signature = { type: tool.type, name, description: typeof tool.description === 'string' ? tool.description : '',
      schema: tool.type === 'custom' ? null : tool.parameters || tool.inputSchema || { type: 'object', properties: {} },
      deferLoading: tool.defer_loading === true, format: tool.type === 'custom' ? tool.format || null : null }
    if (tools.has(key)) {
      const previous = tools.get(key)
      if (!isDeepStrictEqual(previous.signature, signature)) {
        if (previous.revision === revision) invalid('同一工具声明块中存在同名冲突，请为不同工具使用不同名称')
        previous.target[previous.index] = structuredClone(tool)
      }
      previous.signature = signature; previous.revision = revision
      return
    }
    tools.set(key, { signature, revision, target, index: target.length }); target.push(structuredClone(tool))
  }
  for (const [revision, declarations] of batches.entries()) for (const declaration of declarations) {
    if (declaration?.type !== 'namespace') { append(declaration, null, merged, revision); continue }
    const name = nameOf(declaration.name, 64), description = declaration.description ?? ''
    if (typeof description !== 'string' || [...description].length > 1024) invalid('工具命名空间描述必须是至多 1024 个字符的字符串')
    if (!Array.isArray(declaration.tools) || !declaration.tools.length) invalid('工具命名空间不能为空')
    let group = namespaces.get(name)
    if (!group) {
      group = { ...structuredClone(declaration), description, tools: [] }
      namespaces.set(name, { group, revision }); merged.push(group)
    } else {
      const previous = group; group = previous.group
      if (description && group.description && description !== group.description && previous.revision === revision)
        invalid('同一工具声明块中存在命名空间描述冲突')
      if (description) group.description = description
      previous.revision = revision
    }
    for (const tool of declaration.tools) append(tool, name, group.tools, revision)
  }
  return merged
}

/** Reversible compatibility mapping. Freeform tools use a documented {input:string} function wrapper. */
export function dynamicTools(declarations = []) {
  if (!Array.isArray(declarations)) invalid('tools 必须是数组')
  declarations = mergeDynamicDeclarations([declarations])
  const bindings = new Map(), specs = [], namespaceNames = new Set(), topNames = new Set()
  const namespaceAliases = new Map(), codeNames = new Set(), mappedCustomCalls = new Set()
  const key = (namespace, name) => `${namespace || ''}/${name}`
  const codeName = (namespace, name) => !namespace ? name
    : namespace.endsWith('_') || name.startsWith('_') ? namespace + name : `${namespace}__${name}`
  for (const tool of declarations) {
    if (tool?.type === 'namespace') {
      const name = nameOf(tool.name, 64)
      if (namespaceNames.has(name)) invalid('重复工具命名空间')
      if (!Array.isArray(tool.tools) || !tool.tools.length) invalid('工具命名空间不能为空')
      namespaceNames.add(name)
    } else {
      const name = nameOf(tool?.name)
      if (topNames.has(name)) invalid('重复工具名称')
      topNames.add(name)
    }
  }
  for (const name of [...namespaceNames])
    namespaceAliases.set(name, reserved.has(name) || mcpReserved(name) ? toolAlias(name, namespaceNames, 64) : name)
  const add = (tool, namespace = null, officialNamespace = null, usedNames = topNames) => {
    if (!object(tool) || !['function', 'custom'].includes(tool.type)) unsupported('tools.type')
    const name = nameOf(tool.name)
    let officialName = mcpReserved(name) || !namespace && (reserved.has(name) || builtinFunctions.has(name))
      ? toolAlias(name, usedNames, 128) : name
    // Code mode flattens namespace/name pairs; preserve distinct external tools.
    while (codeNames.has(codeName(officialNamespace, officialName))) officialName = toolAlias(name, usedNames, 128)
    codeNames.add(codeName(officialNamespace, officialName))
    const officialKey = key(officialNamespace, officialName)
    if (bindings.has(officialKey)) invalid('重复工具名称')
    bindings.set(officialKey, { namespace, officialNamespace, name, officialName, custom: tool.type === 'custom' })
    const description = typeof tool.description === 'string' ? tool.description : ''
    const inputSchema = tool.type === 'custom' ? {
      type: 'object', properties: { input: { type: 'string', description: 'Complete original freeform tool input.' } },
      required: ['input'], additionalProperties: false,
    } : (tool.parameters || tool.inputSchema || { type: 'object', properties: {} })
    if (!object(inputSchema)) invalid('工具 JSON Schema 无效')
    return { type: 'function', name: officialName, description: tool.type === 'custom'
      ? `${description}\nPass the complete freeform tool input as the input string.\n${tool.format?.definition || ''}` : description,
    inputSchema, ...(tool.defer_loading === true ? { deferLoading: true } : {}) }
  }
  for (const tool of declarations) {
    if (tool?.type === 'namespace') {
      const name = tool.name, officialName = namespaceAliases.get(name)
      const names = new Set()
      for (const entry of tool.tools) {
        const child = nameOf(entry?.name)
        if (names.has(child)) invalid('重复工具名称')
        names.add(child)
      }
      const description = tool.description ?? ''
      if (typeof description !== 'string' || [...description].length > 1024) invalid('工具命名空间描述必须是至多 1024 个字符的字符串')
      specs.push({ type: 'namespace', name: officialName, description,
        tools: tool.tools.map((entry) => add(entry, name, officialName, names)) })
    } else if (tool.defer_loading === true) {
      const namespace = toolAlias('deferred', namespaceNames, 64)
      specs.push({ type: 'namespace', name: namespace, description: '', tools: [add(tool, null, namespace)] })
    } else specs.push(add(tool))
  }
  const findClient = (item) => [...bindings.values()].find((binding) =>
    binding.name === item.name && binding.namespace === (item.namespace || null))
  return {
    specs,
    clientBinding(item) { return findClient(item) },
    binding(namespace, name) { return bindings.get(key(namespace, name)) },
    toClient(item) {
      const clean = structuredClone(item)
      delete clean.internal_chat_message_metadata_passthrough
      if (item.type !== 'function_call') return clean
      const binding = bindings.get(key(item.namespace, item.name))
      if (!binding) return clean
      const result = clean
      result.name = binding.name
      if (binding.namespace) result.namespace = binding.namespace
      else delete result.namespace
      if (binding.custom) {
        let args
        try { args = JSON.parse(item.arguments) } catch { invalid('官方客户端返回了无效的自定义工具参数') }
        if (!object(args) || typeof args.input !== 'string') invalid('自定义工具缺少 input 字符串')
        result.type = 'custom_tool_call'; result.input = args.input; delete result.arguments
      }
      return result
    },
    toOfficial(item) {
      const result = structuredClone(item)
      // Encrypted history binds its original item ID. Removing it makes core
      // assign a new ID and invalidates the opaque token. Only ordinary replay
      // items may discard caller IDs; never decode or rewrite encrypted content.
      const boundIdentity = ['reasoning', 'compaction'].includes(item.type) &&
        typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0
      if (!boundIdentity && item.type !== 'agent_message') delete result.id
      delete result.internal_chat_message_metadata_passthrough
      if (['function_call', 'custom_tool_call'].includes(item.type)) {
        const binding = findClient(item)
        // Calls in injected history are inert data, including tools no longer
        // declared for the current turn. Never execute or invent a new tool.
        if (!binding) return result
        result.name = binding.officialName
        if (binding.officialNamespace) result.namespace = binding.officialNamespace
        else delete result.namespace
        if (item.type === 'custom_tool_call') {
          if (typeof item.input !== 'string') invalid('自定义工具输入必须是字符串')
          result.type = 'function_call'; result.arguments = JSON.stringify({ input: item.input }); delete result.input
          mappedCustomCalls.add(item.call_id)
        }
      } else if (item.type === 'custom_tool_call_output' && mappedCustomCalls.has(item.call_id)) result.type = 'function_call_output'
      return result
    },
  }
}

/** Native hosted search is configured on the official thread, never exposed as a caller function. */
function splitHostedSearch(batches) {
  let mode = 'disabled'
  const dynamic = batches.map((batch) => {
    let batchMode
    return batch.filter((tool) => {
      if (!['web_search', 'web_search_preview'].includes(tool?.type)) return true
      for (const key of Object.keys(tool))
        if (!['type', 'external_web_access'].includes(key)) unsupported(`tools.web_search.${key}`)
      if (tool.external_web_access != null && typeof tool.external_web_access !== 'boolean')
        invalid('tools.web_search.external_web_access 必须是布尔值')
      const next = tool.external_web_access === false ? 'cached' : 'live'
      if (batchMode && batchMode !== next) invalid('同一工具声明块中存在冲突的搜索配置')
      batchMode = next; mode = next
      return false
    })
  })
  return { dynamic, mode }
}

export function normalizeAppServerRequest(body) {
  body = filterAppServerRequest(body)
  if (!object(body) || typeof body.model !== 'string' || !body.model.trim()) invalid('model 必须是非空字符串')
  let items = typeof body.input === 'string'
    ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: body.input }] }] : body.input
  if (!Array.isArray(items) || !items.length || items.some((item) => !object(item))) invalid('input 必须是非空消息数组')
  if (body.tools != null && !Array.isArray(body.tools)) invalid('tools 必须是数组')
  const declarationBatches = []
  items = items.filter((item) => {
    if (item.type !== 'additional_tools') return true
    const additional = item.tools ?? item.additional_tools
    if (!Array.isArray(additional)) invalid('additional_tools 声明无效')
    declarationBatches.push(additional); return false
  }).map((item) => {
    if (!item.type && item.role) item = { ...item, type: 'message' }
    if (item.type === 'message' && !['user', 'assistant', 'developer', 'system'].includes(item.role)) invalid('消息角色无效')
    if (item.type === 'agent_message') {
      // Agent payloads belong to the official client. Never unwrap an opaque
      // part, promote it to a user instruction, or replace its item ID.
      if (![item.author, item.recipient].every(v => typeof v === 'string' && v.trim()) ||
          !Array.isArray(item.content) || !item.content.length || !item.content.every(part =>
            (part?.type === 'input_text' && typeof part.text === 'string') ||
            (part?.type === 'encrypted_content' && typeof part.encrypted_content === 'string' && part.encrypted_content.length)))
        invalid('子代理消息来源、目标或内容无效')
    }
    if (!['agent_message', 'message', 'reasoning', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output',
      'web_search_call', 'image_generation_call', 'compaction', 'configuration_update'].includes(item.type)) unsupported(`input.${item.type}`)
    if (item.type === 'configuration_update' && (typeof item.reasoning?.effort !== 'string' || !item.reasoning.effort.trim()))
      invalid('configuration_update 缺少思考强度')
    const copy = structuredClone(item)
    for (const field of ['content', 'output']) {
      if (Array.isArray(copy[field])) copy[field] = copy[field].map(p => p?.type === 'input_audio' ? audioPart(p) : p)
    }
    return copy
  })
  if (!items.length) invalid('input 缺少消息')
  if (body.instructions != null && typeof body.instructions !== 'string') invalid('instructions 必须是字符串')
  if (body.reasoning != null && !object(body.reasoning)) invalid('reasoning 必须是对象')
  for (const field of ['effort', 'summary']) if (body.reasoning?.[field] != null && typeof body.reasoning[field] !== 'string')
    invalid(`reasoning.${field} 必须是字符串`)
  let outputSchema
  if (body.text?.format) {
    if (!object(body.text.format.schema)) invalid('text.format.schema 必须是对象')
    outputSchema = body.text.format.schema
  }
  if (body.tools?.length) declarationBatches.push(body.tools)
  const search = splitHostedSearch(body.tool_choice === 'none' ? [] : declarationBatches)
  const tools = dynamicTools(mergeDynamicDeclarations(search.dynamic))

  return { items, tools, webSearchMode: search.mode, instructions: body.instructions || '', model: body.model.trim(),
    hasToolDeclarations: body.tools != null || declarationBatches.length > 0 || body.tool_choice === 'none',
    hasInstructions: Object.hasOwn(body, 'instructions'),
    effort: body.reasoning?.effort, summary: body.reasoning?.summary, serviceTier: body.service_tier,
    outputSchema, previousResponseId: body.previous_response_id || null,
    fingerprint: JSON.stringify([body.instructions || '', tools.specs, search.mode]) }
}

/** Full-history callers must append to the exact previously returned history; no truncation or guessed replay. */
export function historyDelta(previous, incoming, format = 'openai.responses') {
  const projected = format === 'openai.chat' ? previous.filter((item) => item.type !== 'reasoning') : previous
  const comparable = (item) => {
    const value = structuredClone(item)
    delete value.id; delete value.status
    if (value.type === 'reasoning') {
      for (const field of ['content', 'summary'])
        if (value[field] == null || Array.isArray(value[field]) && !value[field].length) delete value[field]
    }
    if (value.type === 'function_call' && typeof value.arguments === 'string') {
      try { value.arguments = JSON.parse(value.arguments) } catch { /* Preserve invalid/raw arguments exactly. */ }
    }
    if (format === 'openai.chat') delete value.phase
    if (value.type === 'message') {
      if (typeof value.content === 'string') value.content = [{ type: value.role === 'assistant' ? 'output_text' : 'input_text', text: value.content }]
      for (const part of value.content || []) {
        if (Array.isArray(part.annotations) && !part.annotations.length) delete part.annotations
        if (Array.isArray(part.logprobs) && !part.logprobs.length) delete part.logprobs
      }
    }
    return value
  }
  if (incoming.length <= projected.length || !projected.every((item, i) => isDeepStrictEqual(comparable(item), comparable(incoming[i]))))
    throw codexError('codex_history_mismatch', '历史与官方会话不一致，请发送完整且未改写的历史或使用 previous_response_id', 409)
  return incoming.slice(projected.length)
}

export function userInput(item) {
  if (item?.type !== 'message' || item.role !== 'user') invalid('新回合必须以用户消息结束')
  const content = typeof item.content === 'string' ? [{ type: 'input_text', text: item.content }] : item.content
  if (!Array.isArray(content) || !content.length) invalid('用户消息不能为空')
  return content.map((part) => {
    if (part?.type === 'input_text' && typeof part.text === 'string') return { type: 'text', text: part.text, textElements: [] }
    if (part?.type === 'input_image') return { type: 'image', url: safeImage(part.image_url) }
    if (part?.type === 'input_audio') {
      const audio = audioPart(part)
      return audio.file_id ? { type: 'audio', fileId: audio.file_id } : { type: 'audio', url: audio.audio_url }
    }
    invalid('用户消息包含官方客户端不支持的内容')
  })
}

export function toolOutputContent(item) {
  if (typeof item.output === 'string') return [{ type: 'inputText', text: item.output }]
  if (!Array.isArray(item.output) || !item.output.length) invalid('工具输出必须是字符串或内容数组')
  return item.output.map((part) => {
    if (part?.type === 'input_text' && typeof part.text === 'string') return { type: 'inputText', text: part.text }
    if (part?.type === 'input_image') return { type: 'inputImage', imageUrl: safeImage(part.image_url) }
    if (part?.type === 'input_audio' && part.file_id == null) return { type: 'inputAudio', audioUrl: audioPart(part).audio_url }
    invalid('工具输出包含不支持的内容')
  })
}
