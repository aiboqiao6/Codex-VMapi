import { ACCOUNT_TEST_PREEMPTED, accountTests, claimManualPelican } from '../admin/account-test-control.mjs'
const isClientStream = (body, headers = {}) =>
  body?.stream === true || String(headers.accept || '').includes('text/event-stream')
import { handleCodexImages, handleCodexProtocol, handleCodexSearch } from './handle-codex.mjs'
import { isMultipartFormData, normalizeImageEditBody } from './image-edit-multipart.mjs'
import { readRawBody } from '../http/respond.mjs'
import { detectInboundPlatform } from './platform-detect.mjs'
import { applyCodexInboundModelRewrite } from './codex-model-mapping.mjs'
import { summarizeBody, presentedApiKeyForLog } from '../admin/request-log.mjs'
import { reasoningEffortOf, sessionIdForLog } from './log-fields.mjs'
import { ownerScopeFromRequest } from '../admin/resource-owner.mjs'
import { keyScopeFromRequest, vmPoolDenial } from '../admin/key-scope.mjs'
import { isValidVmId } from '../vm/vm-file.mjs'
import { makeError, validateRequestBody, ErrorType, ErrorCode } from '../core/errors.mjs'
import { extractCallerSession } from '../identity/identity-rewrite.mjs'
import { isNoAvailableAccountError, recordAccountAlert } from '../admin/account-alerts.mjs'
import { normalizeAccountTesting } from '../pool/account-health-policy.mjs'
import { extractPanelToken, verifyPanelSession } from '../core/security.mjs'
import { resolveInferenceBackend } from '../pool/inference-backend.mjs'

export function createHandleProtocol(deps) {
  const json = (res, status, body, ...args) => {
    if (status >= 400 && isNoAvailableAccountError(body?.error?.code))
      recordAccountAlert(
        deps.cfg?.paths?.project,
        { type: 'no_available_accounts', code: body.error.code },
        {
          cooldownMs:
            normalizeAccountTesting(getRouting()?.codex?.account_testing).notification_cooldown_seconds * 1000,
        },
      )
    if (res && status >= 400 && typeof body?.error?.message === 'string')
      res._kinErrorMessage = body.error.message.slice(0, 4000)
    return deps.json(res, status, body, ...args)
  }
  const writeSSEHeaders = (...args) => deps.writeSSEHeaders(...args)
  const readBody = (...args) => deps.readBody(...args)
  const requireAuth = (...args) => deps.requireAuth(...args)
  const cfg = deps.cfg
  const requestLog = deps.requestLog
  const stickyRouter = deps.stickyRouter
  const accountQuota = deps.accountQuota
  const apiKeyStore = deps.apiKeyStore
  const stats = deps.stats
  const routingConfigPath = deps.routingConfigPath
  const getRouting = () => (typeof deps.getRoutingConfig === 'function' ? deps.getRoutingConfig() : deps.routingConfig)
  const getHealthMonitor = () =>
    typeof deps.getHealthMonitor === 'function' ? deps.getHealthMonitor() : deps.healthMonitor
  const getFailoverRunner = () =>
    typeof deps.getFailoverRunner === 'function' ? deps.getFailoverRunner() : deps.failoverRunner

  function acquireClientKey(req, res) {
    if (!req.apiKeyRecord) return { ok: true }
    const gate = apiKeyStore.acquire(req.apiKeyRecord)
    if (!gate.ok) return gate
    let released = false
    const release = () => {
      if (!released) {
        released = true
        apiKeyStore.release(req.apiKeyRecord)
      }
    }
    res.once('finish', release)
    res.once('close', release)
    return { ok: true }
  }

  async function handleProtocol(req, res, protocol, pathName, { testSignal, testPriority = 0 } = {}) {
    const logCtx = requestLog.start(req, { protocol, pathName })
    res._kinRequestId = logCtx.request_id
    // Registers its own 'finish' listener first so status/headers are final when finish() runs.
    requestLog.tapResponse?.(logCtx, res)
    const logBag = {
      protocol,
      model: null,
      stream: false,
      inbound_body: null,
      inbound_summary: null,
      hop_meta: null,
      upstream_status: null,
      outbound_body: null,
      outbound_headers: null,
      outbound_headers_source: 'unavailable',
      worker_envelope_headers: null,
      outbound_summary: null,
      cache_continuity: null,
      vm_id: null,
      account_id: null,
      workspace: 'client',
      has_tools: null,
      usage: null,
      error_code: null,
      error_message: null,
      via: 'go-worker-pool',
      attempt_count: null,
      final_state: null,
      final_account_id: null,
      requested_model: null,
      upstream_model: null,
      first_token_ms: null,
      stop_reason: null,
      session_id: null,
      reasoning_effort: null,
      outbound_session_id: null,
    }
    res.on('finish', () => {
      try {
        const groupId = req.apiKeyRecord?.group_id ?? 1
        if (req.apiKeyRecord && logBag.usage) apiKeyStore.recordUsage(req.apiKeyRecord, logBag.usage)
        requestLog.finish(logCtx, {
          status: res.statusCode || 0,
          api_key_kind: req.apiKeyKind || null,
          api_key_id: req.apiKeyRecord?.id || null,
          user_id: req.apiKeyRecord?.user_id ?? null,
          group_id: groupId,
          ...logBag,
          error_message: logBag.error_message || res._kinErrorMessage || null,
        })
      } catch {}
    })
    if (!requireAuth(req, res)) {
      logBag.error_code = req.authError?.code || ErrorCode.INVALID_API_KEY
      logBag.error_message = req.authError?.message || 'Invalid credentials'
      logBag.api_key_presented = presentedApiKeyForLog(req.presentedApiKey)
      return
    }

    let inbound
    try {
      inbound = await readBody(req)
    } catch (error) {
      stats.errors++
      logBag.error_code = error?.body?.error?.code || ErrorCode.INVALID_JSON
      logBag.error_message = error?.body?.error?.message || String(error?.message || error)
      if (error?.body?.error) return json(res, error.status || 400, error.body)
      return json(
        res,
        400,
        makeError({
          type: ErrorType.INVALID_REQUEST,
          code: ErrorCode.INVALID_JSON,
          message: String(error?.message || error),
          status: 400,
        }).body,
      )
    }
    logBag.inbound_body = inbound
    logBag.inbound_summary = summarizeBody(inbound)
    logBag.model = inbound?.model || null
    logBag.requested_model = inbound?.model || null
    logBag.stream = isClientStream(inbound, req.headers)
    logBag.has_tools = Array.isArray(inbound?.tools) && inbound.tools.length > 0
    logBag.session_id = sessionIdForLog(extractCallerSession({ inbound, headers: req.headers }))
    logBag.reasoning_effort = reasoningEffortOf(inbound)

    if (resolveInferenceBackend(req) === 'api')
      return json(res, 410, { error: { code: 'api_account_retired', message: '上游 API Key 账号已停用' } })
    const rewritten = applyCodexInboundModelRewrite(inbound, getRouting() || {})
    if (!rewritten.ok) return json(res, 400, { error: { code: rewritten.code, message: rewritten.message } })
    const body = rewritten.body || inbound
    const platform = detectInboundPlatform(body.model)
    if (!platform.ok || platform.platform !== 'openai')
      return json(res, 400, {
        error: { code: 'model_not_supported', message: 'Only GPT models are available', param: 'model' },
      })
    const check = validateRequestBody(protocol, body)
    if (!check.ok) return json(res, check.errorResult.status, check.errorResult.body)
    const keyScope = keyScopeFromRequest(req)
    const denial = vmPoolDenial(keyScope)
    if (denial) return json(res, 403, { error: { code: 'vm_pool_unavailable', message: denial.message } })
    if (!['all', 'openai'].includes(keyScope.group_type))
      return json(res, 403, { error: { code: 'key_group_mismatch', message: 'Key does not allow GPT accounts' } })
    const lease = acquireClientKey(req, res)
    if (!lease.ok) return json(res, lease.status, { error: { code: lease.code, message: lease.message } })
    return handleCodexProtocol({
      req,
      res,
      protocol,
      ctx: { path: pathName, protocol, body, headers: { ...req.headers } },
      inbound,
      logBag,
      stats,
      json,
      writeSSEHeaders,
      routing: getRouting() || {},
      projectRoot: cfg.paths.project,
      captureOutbound: logCtx.capture_outbound === true,
      ops: deps.codexOps || {},
      requestStartedAt: logCtx.t0,
      stickyRouter,
      sessions: accountQuota?.sessions || null,
      body,
      ownerScope: ownerScopeFromRequest(req, apiKeyStore?.users),
      // Waiting is not another API call. Revalidate access without acquiring a second key/RPM lease.
      refreshAdmission: () => {
        if (req.apiKeyKind === 'managed') {
          const current = apiKeyStore.authenticate(req.presentedApiKey)
          const row = current?.record
          if (!current?.ok || !row || row.id !== req.apiKeyRecord?.id || row.user_id !== req.apiKeyRecord.user_id ||
              !['active', 'quota_exhausted'].includes(row.status) ||
              (row.expires_at && Date.parse(row.expires_at) <= Date.now()) ||
              (row.quota_requests > 0 && row.quota_requests_used >= row.quota_requests)) return null
          req.apiKeyRecord = row
        } else if (req.panelUser && req.apiKeyKind !== 'master') {
          const panel = verifyPanelSession(extractPanelToken(req) || req.presentedApiKey)
          if (!panel || panel.user !== req.panelUser) return null
        }
        return { routing: getRouting() || {}, ownerScope: ownerScopeFromRequest(req, apiKeyStore?.users) }
      },
      testSignal,
      testPriority,
    })
  }

  /** POST /v1/alpha/search (Codex web search): same logging, auth and body handling as handleProtocol. */
  async function handleSearch(req, res, pathName) {
    const protocol = 'openai.search'
    const logCtx = requestLog.start(req, { protocol, pathName })
    res._kinRequestId = logCtx.request_id
    requestLog.tapResponse?.(logCtx, res)
    const logBag = {
      protocol,
      model: null,
      stream: false,
      inbound_summary: null,
      upstream_status: null,
      vm_id: null,
      account_id: null,
      usage: null,
      error_code: null,
      error_message: null,
      via: 'codex-search',
      attempt_count: null,
      final_state: null,
    }
    res.on('finish', () => {
      try {
        const groupId = req.apiKeyRecord?.group_id ?? 1
        if (req.apiKeyRecord && logBag.usage) apiKeyStore.recordUsage(req.apiKeyRecord, logBag.usage)
        requestLog.finish(logCtx, {
          status: res.statusCode || 0,
          api_key_kind: req.apiKeyKind || null,
          api_key_id: req.apiKeyRecord?.id || null,
          user_id: req.apiKeyRecord?.user_id ?? null,
          group_id: groupId,
          ...logBag,
          error_message: logBag.error_message || res._kinErrorMessage || null,
        })
      } catch {}
    })
    if (!requireAuth(req, res)) {
      logBag.error_code = req.authError?.code || ErrorCode.INVALID_API_KEY
      logBag.error_message = req.authError?.message || 'Invalid credentials'
      logBag.api_key_presented = presentedApiKeyForLog(req.presentedApiKey)
      return
    }
    let body
    try {
      body = await readBody(req)
    } catch (error) {
      stats.errors++
      logBag.error_code = error?.body?.error?.code || ErrorCode.INVALID_JSON
      logBag.error_message = error?.body?.error?.message || String(error?.message || error)
      if (error?.body?.error) return json(res, error.status || 400, error.body)
      return json(
        res,
        400,
        makeError({
          type: ErrorType.INVALID_REQUEST,
          code: ErrorCode.INVALID_JSON,
          message: String(error?.message || error),
          status: 400,
        }).body,
      )
    }
    const lease = acquireClientKey(req, res)
    if (!lease.ok) return json(res, lease.status, { error: { code: lease.code, message: lease.message } })
    logBag.model = typeof body?.model === 'string' ? body.model : null
    logBag.inbound_summary = summarizeBody(body)
    return handleCodexSearch({
      req,
      res,
      body,
      logBag,
      stats,
      json,
      routing: getRouting() || {},
      projectRoot: cfg.paths.project,
      stickyRouter,
      ownerScope: ownerScopeFromRequest(req, apiKeyStore?.users),
    })
  }

  /** Field names and image count only: Images bodies carry base64 uploads. */
  function summarizeImagesBody(body) {
    if (!body || typeof body !== 'object') return null
    return {
      model: typeof body.model === 'string' ? body.model : null,
      fields: Object.keys(body).sort(),
      images: Array.isArray(body.images) ? body.images.length : body.image ? 1 : 0,
      mask: body.mask != null,
    }
  }

  /** POST /v1/images/{generations,edits}: same logging and auth as search; edits also take multipart. */
  async function handleImages(req, res, pathName, kind) {
    const protocol = 'openai.images'
    const logCtx = requestLog.start(req, { protocol, pathName })
    res._kinRequestId = logCtx.request_id
    requestLog.tapResponse?.(logCtx, res)
    const logBag = {
      protocol,
      model: null,
      stream: false,
      inbound_summary: null,
      upstream_status: null,
      vm_id: null,
      account_id: null,
      usage: null,
      error_code: null,
      error_message: null,
      via: 'codex-images',
      attempt_count: null,
      final_state: null,
    }
    res.on('finish', () => {
      try {
        const groupId = req.apiKeyRecord?.group_id ?? 1
        if (req.apiKeyRecord && logBag.usage) apiKeyStore.recordUsage(req.apiKeyRecord, logBag.usage)
        requestLog.finish(logCtx, {
          status: res.statusCode || 0,
          api_key_kind: req.apiKeyKind || null,
          api_key_id: req.apiKeyRecord?.id || null,
          user_id: req.apiKeyRecord?.user_id ?? null,
          group_id: groupId,
          ...logBag,
          error_message: logBag.error_message || res._kinErrorMessage || null,
        })
      } catch {}
    })
    if (!requireAuth(req, res)) {
      logBag.error_code = req.authError?.code || ErrorCode.INVALID_API_KEY
      logBag.error_message = req.authError?.message || 'Invalid credentials'
      logBag.api_key_presented = presentedApiKeyForLog(req.presentedApiKey)
      return
    }
    let body
    try {
      const raw = await readRawBody(req)
      const contentType = req.headers?.['content-type']
      if (kind === 'edits' && isMultipartFormData(contentType)) {
        const converted = await normalizeImageEditBody(raw, contentType)
        if (!converted.ok) {
          stats.errors++
          logBag.error_code = 'invalid_image_edit'
          logBag.error_message = converted.message
          return json(
            res,
            400,
            makeError({
              type: ErrorType.INVALID_REQUEST,
              code: 'invalid_image_edit',
              message: converted.message,
              status: 400,
            }).body,
          )
        }
        body = converted.body
      } else {
        const text = raw.toString('utf8')
        body = text ? JSON.parse(text) : {}
      }
    } catch (error) {
      stats.errors++
      logBag.error_code = error?.body?.error?.code || ErrorCode.INVALID_JSON
      logBag.error_message = error?.body?.error?.message || String(error?.message || error)
      if (error?.body?.error) return json(res, error.status || 400, error.body)
      return json(
        res,
        400,
        makeError({
          type: ErrorType.INVALID_REQUEST,
          code: ErrorCode.INVALID_JSON,
          message: String(error?.message || error),
          status: 400,
        }).body,
      )
    }
    logBag.model = typeof body?.model === 'string' ? body.model : null
    logBag.inbound_summary = summarizeImagesBody(body)
    return handleCodexImages({
      req,
      res,
      kind,
      body,
      logBag,
      stats,
      json,
      routing: getRouting() || {},
      projectRoot: cfg.paths.project,
      stickyRouter,
      ownerScope: ownerScopeFromRequest(req, apiKeyStore?.users),
    })
  }

  async function handleAccountTestProtocol(req, res, protocol, pathName) {
    const vmId = String(req.headers?.['x-kin-vm'] || '').trim()
    if (!isValidVmId(vmId)) return handleProtocol(req, res, protocol, pathName)
    if (!requireAuth(req, res)) return
    if (req.apiKeyKind !== 'master') return handleProtocol(req, res, protocol, pathName)
    claimManualPelican(req, vmId)
    const controller = new AbortController()
    const abort = () => controller.abort()
    req.once?.('aborted', abort)
    res.once?.('close', abort)
    const scheduled = req.headers['x-kin-scheduled-message'] === '1'
    const batch = req.headers['x-kin-test-batch'] === '1'
    const testPriority = scheduled ? 0 : batch ? 2 : 1
    const run = (testSignal) => handleProtocol(req, res, protocol, pathName, { testSignal, testPriority })
    try {
      if (scheduled) {
        const result = await accountTests.tryRunIdle(vmId, async (testSignal) => {
          await run(testSignal)
          return true
        })
        if (!result) return json(res, 409, { error: { code: 'account_test_busy', message: '账号正在进行鹈鹕测试' } })
        return
      }
      return await accountTests.run(vmId, run, {
        signal: controller.signal,
        batch,
      })
    } catch (error) {
      if (error?.code === 'account_test_busy' && !controller.signal.aborted)
        return json(res, 409, { error: { code: error.code, message: error.message } })
      if (error === ACCOUNT_TEST_PREEMPTED && !controller.signal.aborted)
        return json(res, 409, { error })
      if (!controller.signal.aborted) throw error
    } finally {
      req.off?.('aborted', abort)
      res.off?.('close', abort)
    }
  }

  return {
    handleProtocol: handleAccountTestProtocol,
    handleSearch,
    handleImages,
  }
}
