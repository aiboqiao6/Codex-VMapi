import { validateDispatch } from '../pool/codex-dispatch.mjs'
import { clearEmergencyAccountGuard } from '../pool/account-health-policy.mjs'
import { randomUUID } from 'node:crypto'
import { clearOpenAIAccountHold, openAIAccountHold, openAIProxyInFlight, wakeOpenAIWaiter } from '../pool/openai-account-runtime.mjs'
import { clearResidentProtection, releaseLoginProtection, markResidentAccountLogin, normalizeMessageSchedule } from '../pool/resident-account-policy.mjs'
import {
  browserCatalog,
  browserControl,
  inspectBrowserContainer,
  browserSelection,
  stageLegacyDockerBrowser,
  randomHardwareDraft,
  handleDockerBrowserRoute,
  assertBrowserProxyMutable,
} from '../browser/docker-browser.mjs'
/**
 * /admin and /api/panel routes. Login / logout / me and { ok, data }
 * envelopes are unchanged; slot start/reload go through startSlotReady.
 */
import fs from 'node:fs'
import { managementPayload } from '../core/gpt-edition.mjs'
import path from 'node:path'
import {
  verifyPanelLogin,
  createPanelSession,
  extractPanelToken,
  panelSessionCookie,
  panelCookieSecure,
  clearPanelSessionCookie,
  revokePanelSession,
  revokePanelSessionsForUser,
  getPanelAdmin,
} from '../core/security.mjs'
import { loadDistillRules, saveDistillRules, validateDistillPatch } from '../core/distill-detect.mjs'
import { applyRefusalGuardPatch, refusalGuardPolicy } from '../core/refusal-guard.mjs'
import {
  applyJevPatch,
  buildScopeInventory,
  listPolicyModels as listDecisionModels,
  publicJevConfig,
  readJevConfig,
} from '../protocol/jev-intercept.mjs'
import { RefusalGuardsRepo } from '../db/repos/refusal-guards-repo.mjs'
import { RefusalDeviceBlocksRepo } from '../db/repos/refusal-device-blocks-repo.mjs'
import { SettingsRepo } from '../db/repos/settings-repo.mjs'
import { parseCodexImportPayload, upsertCodexAccount, readCodexAccounts } from '../vm/codex-slot.mjs'

import { persistSlotAuthScheme } from '../oauth/oauth-credentials.mjs'
import { invalidateLiveCredentialCache } from './panel-live-credentials.mjs'
import { ensureCodexKernel, stopCodexKernel } from '../transport/codex-kernel-supervisor.mjs'
import { manageCodexAccountContainer } from '../vm/codex-account-container.mjs'
import {
  getGptModelPolicy,
  listGptPolicyModels,
  listImageToolModels,
  saveGptModelPolicy,
  resetGptModelPolicy,
} from '../protocol/gpt-model-policy.mjs'
import { standardSeedPolicy } from '../protocol/seed-policy.mjs'

import { runVmTestChat, resolveTestModels, syncCodexCatalog } from './vm-test-chat.mjs'
import { VmTestScheduleError } from './vm-test-schedule.mjs'
import { clearAccountLoginGuard, observeAccountFailure, requestAccountReview } from './account-health-monitor.mjs'
import { AccountTestBatch } from './account-test-batch.mjs'
import { consoleSettings, validateConsoleSettingsPatch } from '../core/console-settings.mjs'
import { validateGatewaySettingsPatch } from '../core/gateway-settings.mjs'
import { readDockerHardware, applyDockerHardware, validateDockerHardware } from '../vm/docker-hardware.mjs'
import { readCatalogSync, syncGptCatalog } from './catalog-monitor.mjs'
import { publicKeyView } from './api-keys.mjs'
import { assertVmScope, normalizeKeyScope } from './key-scope.mjs'
import {
  assertVmPoolExists,
  vmPoolHttpStatus,
  vmPoolsFor,
} from './vm-pools.mjs'
import { publicUserView } from './panel-users.mjs'
import { authorizePanelRoute, mePayload, panelIdentity } from './panel-acl.mjs'
import { createAccountCardsHandler } from './account-cards-routes.mjs'
import {
  denyIfUserCannotDeleteVm,
  denyIfUserMissesKey,
  denyIfUserMissesProxy,
  denyIfUserMissesVm,
  userMissesVmId,
} from './panel-tenant.mjs'
import {
  VM_ORIGIN,
  canBindProxyToVm,
  assignOriginForOwner,
  clampVmCreateQuota,
  countUserCreatedVms,
  filterVmsForPanel,
  normalizeOwnerId,
  vmOwnerId,
} from './resource-owner.mjs'
import { servePoolSeatStream } from './pool-seat-stream.mjs'
import { detectProxyImportFormat, normalizeProxyImportText } from '../vm/proxy-import-format.mjs'
import { logsToCsv, logsToJsonl } from './request-log.mjs'
import {
  listVms,
  getVm,
  summarizeVm,
  getActiveVmId,
  setActiveVm,
  clearActiveVm,
  setVmSchedulable,
  holdSchedulableSlots,
  resumeSchedulableSlots,
  waitForSlotDrain,
  KERNEL_UPDATE_HOLD,
  markKernelRestartPending,
  clearKernelRestartPending,
  bindVmProxy,
  applyVmProxyBinding,
  adoptVmProxyBinding,
  patchVmRecord, syncCodexQuotaSchedule,
  vmHasSchedulableCredential,
  persistAllowedModels,
  persistSlotEnginePolicy,
  persistVmActiveHours,
  persistVmScheduleLevel,
  persistVmOwner,
  persistVmTimezone,
} from '../vm/vm-registry.mjs'
import { fillVmTimezoneFromExit, syncVmTimezoneFromProxy } from '../vm/proxy-timezone.mjs'
import { validTimezone } from '../core/timezone.mjs'
import { stampVmKind, isCodexVm } from '../vm/vm-kind.mjs'
import { parseAllowedModelsPatch } from '../pool/slot-model-gate.mjs'
import { parseScheduleLevelInput, manualScheduleLevelOf } from '../pool/credential-weight.mjs'
import { parseActiveHoursInput } from '../pool/active-hours.mjs'
import { parseVmQuotaOverride } from '../pool/vm-quota-override.mjs'
import { validateOpenAIQuotaPatch, normalizeOpenAIQuotaPolicy } from '../pool/openai-quota-policy.mjs'
import { normalizeAccountTesting, accountHealthOf } from '../pool/account-health-policy.mjs'
import { nextDegradedTestAt, readAccountReview, submitAccountReview } from './account-review.mjs'
import { readAccountAlerts, acknowledgeAccountAlert } from './account-alerts.mjs'
import { usesOfficialNativeCodex } from '../transport/codex-native-mode.mjs'
import { callNativeAccount } from '../transport/codex-native-account.mjs'
import { importNativeCodexCredential } from '../transport/codex-native-credentials.mjs'
import { exportCodexCpa } from '../oauth/codex-cpa.mjs'
import { validateInferenceWebsocketPatch } from '../protocol/codex-route.mjs'
import {
  normalizeInferenceConfig,
  normalizeSessionSlots,
  parseKernelDataplanePatch,
  parseSlotEnginePolicyPatch,
  parseSlotPolicyTargets,
  resolveInferenceEngine,
  resolveKernelDataplane,
  SESSION_SLOT_MAX,
  SESSION_SLOT_MIN,
  validateInferenceRoutingPatch,
} from '../vm/slot-engine.mjs'
import { validateTelemetryRoutingPatch } from '../vm/worker-telemetry.mjs'
import { makeError, ErrorType, ErrorCode } from '../core/errors.mjs'
import * as panel from './panel-api.mjs'
import { GATEWAY_CAPABILITIES } from '../vm/execution-context.mjs'
import { withVmLock, atomicWriteJson, isValidVmId, invalidateVmSlotReadCache } from '../vm/vm-file.mjs'
import { snapshotDatabaseMetrics } from '../db/database-metrics.mjs'
import { getUsageCache } from '../oauth/usage-cache.mjs'
import { getDb, getDbPath } from '../db/database.mjs'
import {
  readLocalVersion,
  loadChangelog,
  buildUpdateStatus,
  startHostUpgrade,
} from './release.mjs'
import { clearActiveVmFromDb, removeVmFromDb } from '../vm/vm-db-sync.mjs'
import { normalizeCredentialMode } from '../oauth/credential-mode.mjs'
import { reloadActiveVm } from '../core/config.mjs'
import { OS_CATALOG, kernelForIndex, nextNumericIndex, padVm, STANDARD_LOCALE } from '../vm/vm-runtime.mjs'
import {
  startSlotReady,
  reloadSlotReady,
  stopSlot,
  destroySlot,
  switchSlotInferenceEngine,
  switchInheritedInferenceEngines,
  slotExec,
} from '../vm/slot-runtime.mjs'
import { recreateVmFiles, seedFreshCliHome } from '../vm/vm-recreate.mjs'
import { installNativeAccountRelease } from '../transport/codex-native-release.mjs'
import { diagnoseSlotServices, powerOnSlot, recoverSlot } from '../vm/slot-recovery.mjs'
import { commitVmPackage, exportVmPackage, parseVmPackage } from '../vm/vm-package.mjs'
import { preflightNode } from '../cluster/placement.mjs'
import { normalizeVmConfig, resolveMachineSpec, validateVmConfigPatch } from '../vm/machine-spec.mjs'
import { raiseDockerSlotMemory } from '../vm/docker-slot-memory.mjs'
import { codexKernelTracked } from '../transport/codex-kernel-supervisor.mjs'
import { hostProxyUrlForVm, slotHost } from '../vm/slot-host.mjs'
import { syncIpv6ProxyEgress } from '../vm/proxy-policy-runtime.mjs'
import { proxyBlockedReason } from '../vm/proxy-policy.mjs'
import {
  egressEnabled,
  ensureProxyEgress,
  stopProxyEgress,
  hasBoundExit,
  isLocalEgressId,
  isLocalEgressProxy,
  localEgressIdForNode,
  boundProxyUrl,
  dnsUpstreamChain,
} from '../vm/egress.mjs'
import { collectSlotIdentity } from '../vm/guest-identity.mjs'
import { personaPreviewVars } from '../identity/crs-persona.mjs'
import { buildOutboundProfile } from './outbound-profile.mjs'
import {
  applyGeneratedFingerprint,
  SLOT_LOCALES,
  takenFingerprintKeys,
  writeGuestMachineIdFile,
} from '../identity/workstation-fingerprint.mjs'
import { assignComputerFingerprint } from '../identity/slot-computer.mjs'
import { runFleetUpdate, fleetStatus } from '../vm/fleet-update.mjs'
import { materializeSlotDataplane, inspectKernelChanges, syncWrapSample } from '../vm/wrap-cli-runtime.mjs'
import { refreshClusterSlotPayloads } from '../cluster/remote-slot.mjs'
import { readRawBody as defaultReadRawBody } from '../http/respond.mjs'
import { corsHeadersForRequest } from '../http/cors.mjs'
import { restartRustKernel, writeKernelConfig } from '../transport/rust-kernel-supervisor.mjs'
import { rustKernelHealth, toPublicKernelHealth } from '../transport/rust-kernel-client.mjs'
import { codexKernelHealth } from '../transport/codex-kernel-client.mjs'
import { setManualScheduleWins } from '../pool/schedule-policy.mjs'
import { mergeNotifyConfig, publicNotifyConfig, publicRoutingNotify, sendNotifyTest } from './notify.mjs'
import { UsageLogsView } from '../db/repos/usage-logs-view.mjs'
import {
  applyOnboardingAction,
  buildOnboardingPayload,
  loadOnboardingState,
  onboardingRoleOf,
  onboardingUserOf,
  recordOf,
  saveOnboardingState,
  setOnboardingProfile,
  vmStepFacts,
} from './onboarding.mjs'
import { applyUsageProfile } from './usage-profile.mjs'
import {
  USER_ROLE_DIMENSIONS,
  normalizeDimension,
  normalizeRange,
} from '../db/repos/statistics-repo.mjs'
import { readPanelReport } from './panel-reports.mjs'

/** Tenants always see their own rows; other roles may narrow by `user_id`. */
function logsOwner(req, u) {
  return panelIdentity(req).role === 'user' ? req.panelUserId : u.searchParams.get('user_id') || null
}

const LOCAL_PROXY_MISMATCH_MESSAGE = '本地代理只能绑定到它所在 VPS 上的槽位'

function clusterNodesOf(ctx) {
  try {
    const list = ctx.clusterManager?.list?.()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

function collectOnboardingFacts(req, ctx) {
  const ident = panelIdentity(req)
  const ownerUserId = ident.role === 'user' ? req.panelUserId : null
  const vms = listVms(ctx.cfg.paths.project, ctx.routingConfig)
  const snap = ctx.proxyPool.panelSnapshot({
    role: ident.role,
    ownerUserId: ident.role === 'user' ? req.panelUserId : undefined,
    vms,
    nodes: clusterNodesOf(ctx),
  })
  const visible = filterVmsForPanel(vms, { role: ident.role, userId: ownerUserId })
  const keys = ctx.apiKeyStore.snapshot().keys || []
  const mine =
    ident.role === 'user' ? keys.filter((k) => normalizeOwnerId(k.user_id) === normalizeOwnerId(req.panelUserId)) : keys
  const admin = getPanelAdmin()
  return {
    envPassword: admin.password,
    envAdmin: ctx.panelUsers.getByUsername(admin.username),
    proxyCount: (snap.proxies || []).length,
    ...vmStepFacts(visible),
    activeKeyCount: mine.filter((k) => k.status === 'active').length,
    hasFirstRequest: ctx.requestLog.hasSuccessfulRequest({ owner_user_id: ownerUserId }),
  }
}

function onboardingPayloadFor(req, ctx) {
  const user = onboardingUserOf(req)
  const role = onboardingRoleOf(req)
  const rec = recordOf(loadOnboardingState(new SettingsRepo()), user)
  return buildOnboardingPayload({
    user,
    role,
    status: rec.status,
    profile: rec.profile,
    guide_used: rec.guide_used,
    // Onboarding matches /health: base_url only when PUBLIC_* is configured; else null → browser origin.
    base_url: process.env.PUBLIC_BASE_URL || null,
    facts: collectOnboardingFacts(req, ctx),
  })
}

/** Scrolling-log query string → `UsageLogsView` filters. Empty strings are dropped. */
function usageLogFilters(req, u) {
  const get = (k) => {
    const v = u.searchParams.get(k)
    return v == null || v === '' ? null : v
  }
  const isUser = panelIdentity(req).role === 'user'
  return {
    limit: get('limit'),
    cursor_created_at: get('cursor_created_at'),
    cursor_id: get('cursor_id'),
    user_id: isUser ? null : get('user_id'),
    key_id: get('key_id'),
    vm_id: get('vm_id'),
    account_id: get('account_id'),
    session_id: get('session_id'),
    model: get('model'),
    endpoint: get('endpoint'),
    protocol: get('protocol'),
    status_code: get('status_code'),
    exclude_status_200: get('exclude_status_200') === '1',
    model_mismatch: get('model_mismatch') === '1',
    min_attempt_count: get('min_attempt_count'),
    error_class: get('error_class'),
    exclude_error_class: get('exclude_error_class'),
    include_muted: get('include_muted') === '1',
    debug_only: get('log_mode') === 'debug',
    start_time: get('start_time'),
    end_time: get('end_time'),
    q: get('q'),
    owner_user_id: isUser ? req.panelUserId : null,
  }
}

/**
 * Validated statistics params. `user` may only group by key/model: user and
 * vm groupings would reveal other tenants or the pool layout.
 */
function statsParams(req, u, dimensionKey) {
  const isUser = panelIdentity(req).role === 'user'
  const rawRange = u.searchParams.get('range')
  const rawDim = u.searchParams.get(dimensionKey)
  const range = rawRange ? normalizeRange(rawRange) : 'today'
  if (!range) return { error: `invalid range: ${rawRange}` }
  const dimension = rawDim ? normalizeDimension(rawDim) : 'model'
  if (!dimension) return { error: `invalid ${dimensionKey}: ${rawDim}` }
  if (isUser && !USER_ROLE_DIMENSIONS.includes(dimension)) return { error: `${dimensionKey} not allowed: ${dimension}` }
  return { range, dimension, tz: u.searchParams.get('tz') || 'UTC', owner_user_id: logsOwner(req, u) }
}

async function commitImportedCodexVm({
  cfg,
  vmPath,
  existing,
  account,
  catalogClientVersion = 'auto',
  routingConfig = {},
}) {
  if (usesOfficialNativeCodex(existing)) {
    const root = cfg.paths.project
    const runningBrowser = existing.browser_environment?.container_id &&
      (await inspectBrowserContainer(root, existing)).State?.Running
    if (runningBrowser) {
      const browser = await browserControl(root, existing, 'status')
      if (!browser.resident_supervisor || browser.official_login?.status === 'pending')
        throw Object.assign(new Error('请完成当前登录，或重启旧版 Docker 环境后再导入'), { status: 409 })
      const home = importNativeCodexCredential(root, existing, account, { stageForBrowser: true })
      try { await browserControl(root, existing, 'import-auth') }
      finally { fs.rmSync(path.join(home, 'auth.import.json'), { force: true }) }
    } else {
      importNativeCodexCredential(root, existing, account)
    }
  }
  const wasCodex = isCodexVm(existing)
  const previousPolicy = existing.policy && typeof existing.policy === 'object' ? existing.policy : {}
  const saved = upsertCodexAccount(cfg.paths.project, existing.id, account, { replaceCredentials: true })
  existing.platform = 'openai'
  existing.family = 'codex'
  existing.codex_kernel = true
  existing.codex = {
    ...(existing.codex && typeof existing.codex === 'object' ? existing.codex : {}),
    has_access: !!saved.access_token,
    has_refresh: !!saved.refresh_token,
    chatgpt_account_id: saved.chatgpt_account_id || null,
    email: saved.email || null,
    expires_at: saved.expires_at || null,
  }
  const global = normalizeOpenAIQuotaPolicy(routingConfig.codex?.quota || {})
  const preservePin = (value, override) =>
    previousPolicy[override] === true &&
    typeof previousPolicy[value] === 'number' &&
    Number.isInteger(previousPolicy[value]) &&
    previousPolicy[value] >= 0
  existing.policy = {
    ...previousPolicy,
    maxConcurrency:
      wasCodex && preservePin('maxConcurrency', 'concurrencyOverride')
        ? previousPolicy.maxConcurrency
        : global.max_concurrency,
    concurrencyOverride: wasCodex && preservePin('maxConcurrency', 'concurrencyOverride'),
    maxRpm: wasCodex && preservePin('maxRpm', 'rpmOverride') ? previousPolicy.maxRpm : global.max_rpm,
    rpmOverride: wasCodex && preservePin('maxRpm', 'rpmOverride'),
    maxSessions:
      wasCodex && preservePin('maxSessions', 'sessionsOverride') ? previousPolicy.maxSessions : global.max_sessions,
    sessionsOverride: wasCodex && preservePin('maxSessions', 'sessionsOverride'),
  }
  stampVmKind(existing)
  const writtenCodex = patchVmRecord(cfg.paths.project, existing.id, (vm) => {
    vm.platform = existing.platform
    vm.family = existing.family
    vm.codex_kernel = existing.codex_kernel
    vm.codex = existing.codex
    vm.policy = existing.policy
    markResidentAccountLogin(vm)
    stampVmKind(vm)
  })
  clearAccountLoginGuard(cfg.paths.project, existing.id)
  if (writtenCodex) Object.assign(existing, getVm(cfg.paths.project, existing.id) || writtenCodex)
  let catalog = null
  try {
    // Native imports keep the account stopped; catalog sync belongs to its later startup.
    if (!usesOfficialNativeCodex(existing))
      catalog = await syncCodexCatalog({
        projectRoot: cfg.paths.project,
        vmId: existing.id,
        rotate: true,
        catalogClientVersion,
      })
  } catch {
    catalog = null
  }
  return {
    vm: summarizeVm(existing, cfg.paths.project, routingConfig),
    platform: 'openai',
    catalog: catalog && catalog.ok ? { synced: catalog.synced, ids: catalog.ids } : catalog,
  }
}

function mergeKernelReports(local, cluster) {
  const items = [...(local?.items || []), ...(cluster?.items || [])]
  const failed = items.filter((item) => !item.ok)
  const changed = items.filter((item) => item.kernel_changed === true)
  return {
    ...(local || {}),
    ok: failed.length === 0,
    changed: changed.length > 0,
    total: items.length,
    ok_count: items.length - failed.length,
    failed_count: failed.length,
    changed_count: changed.length,
    items,
    cluster: cluster
      ? { total: cluster.total, ok_count: cluster.ok_count, failed_count: cluster.failed_count }
      : { total: 0, ok_count: 0, failed_count: 0 },
  }
}

async function syncInstalledKernels({
  project,
  routingConfig,
  body = {},
  refreshCluster = refreshClusterSlotPayloads,
}) {
  const all = listVms(project)
  const wanted = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null
  const selected = wanted ? all.filter((vm) => wanted.has(vm.id)) : all
  // Local slots bind the new binaries. Cluster slots bake the same kernel, CLIs
  // and kin-worker telemetry into a content-hashed image, then recreate onto it.
  const localVms = selected.filter((vm) => !slotHost(vm).bakedKernel)
  const clusterVms = selected.filter((vm) => slotHost(vm).bakedKernel)
  const checkOnly = body.restart === false
  const local = checkOnly
    ? inspectKernelChanges(project, localVms, { routing: routingConfig })
    : syncWrapSample(project, localVms, { routing: routingConfig })
  if (!checkOnly) {
    for (const item of local.items || []) {
      if (!item.ok || item.kernel_changed !== true) continue
      const vm = getVm(project, item.id)
      if (!vm || vm.status !== 'running') {
        item.kernel = { ok: true, skipped: true, reason: 'vm_stopped' }
        continue
      }
      if (resolveInferenceEngine(vm, routingConfig) !== 'rust') continue
      writeKernelConfig(project, vm, { routing: routingConfig, timezone: vm.timezone })
      const exec = slotExec(project, vm)
      item.kernel = await restartRustKernel(exec).catch((e) => ({
        ok: false,
        error: String(e?.message || e).slice(0, 200),
      }))
      if (!item.kernel?.ok) {
        markKernelRestartPending(project, item.id, item.kernel?.reason || 'kernel_restart_failed')
        item.ok = false
        item.code = 'kernel_restart_failed'
        item.error = item.kernel?.error || item.kernel?.reason || 'kernel restart failed'
      } else {
        clearKernelRestartPending(project, item.id)
      }
    }
  }
  const traits = body.mode === 'traits' && !checkOnly
  if (traits) {
    for (const vm of localVms) {
      if (isCodexVm(vm)) continue
      const gone = await destroySlot(vm)
      if (!gone.ok) {
        const item = (local.items || []).find((row) => row.id === vm.id)
        if (item) {
          item.ok = false
          item.code = gone.code || 'rebuild_failed'
          item.error = gone.error || '重建新特征失败'
        }
        continue
      }
      const rebuilt = recreateVmFiles(project, vm, { mode: 'traits' })
      const boot = await startSlotReady(rebuilt.vm, project, { recreate: true, routing: routingConfig })
      const item = (local.items || []).find((row) => row.id === vm.id) || {
        id: vm.id,
        ok: true,
        kernel_changed: true,
      }
      item.rebuild = boot.ok ? 'traits' : 'traits_failed'
      if (!boot.ok) {
        item.ok = false
        item.code = boot.code || 'rebuild_failed'
        item.error = boot.error || '重建新特征后启动失败'
      }
      if (!(local.items || []).includes(item)) local.items.push(item)
    }
  }
  const cluster = clusterVms.length
    ? checkOnly
      ? {
          ok: true,
          changed: true,
          total: clusterVms.length,
          ok_count: clusterVms.length,
          failed_count: 0,
          changed_count: clusterVms.length,
          items: clusterVms
            .filter((vm) => !isCodexVm(vm))
            .map((vm) => ({
              id: vm.id,
              node_id: vm.node_id,
              ok: true,
              kernel_changed: true,
              baked: true,
            })),
        }
      : await refreshCluster(project, clusterVms, { routing: routingConfig, recreate: true })
    : null
  const failed = (local.items || []).filter((item) => !item.ok)
  local.ok = failed.length === 0
  local.ok_count = (local.items || []).length - failed.length
  local.failed_count = failed.length
  const report = mergeKernelReports(local, cluster)
  report.mode = traits ? 'traits' : 'keep'
  return report
}

/** Auth-link hint for the slot's proxy: `name · host:port`, or bare host:port when unnamed. */
function slotProxyHint(px = {}, label = null) {
  if (!px.host) return null
  const endpoint = `${px.host}${px.port ? ':' + px.port : ''}`
  return label ? `${label} · ${endpoint}` : endpoint
}

export function createPanelHandler(ctx) {
  let batchTests
  const accountBatch = () =>
    (batchTests ||= new AccountTestBatch({
      root: ctx.cfg.paths.project,
      readVm: (id) => getVm(ctx.cfg.paths.project, id),
      runTest: (id, job, signal) =>
        runVmTestChat({
          projectRoot: ctx.cfg.paths.project,
          vmId: id,
          model: job.model,
          prompt: job.prompt,
          reasoning_effort: job.reasoning_effort,
          max_tokens: 8192,
          baseUrl: `http://127.0.0.1:${ctx.cfg.port}`,
          apiKey: ctx.cfg.api_key,
          accountQuota: ctx.accountQuota,
          assess_quality: false,
          manualPelican: true,
          failure_policy: job.failure_policy,
          extraHeaders: {
            'x-kin-test-batch': '1',
            ...(job.failure_policy === 'keep' ? { 'x-kin-test-keep': '1' } : {}),
          },
          signal,
        }),
      review: (id, result, job, revision) => {
        const vm = getVm(ctx.cfg.paths.project, id)
        if (!vm || (accountHealthOf(vm)?.revision || null) !== revision) return
        return requestAccountReview(ctx.cfg.paths.project, id, result, {
          routing: ctx.routingConfig,
          model: result.model || job.model,
        })
      },
    }))
  // A checkout can change under a live Node process; report its boot version.
  const runningVersion = readLocalVersion(ctx.cfg?.paths?.project)
  const json = (res, status, body, ...args) => ctx.json(res, status, managementPayload(body), ...args)
  const hostUnsupported = (res, vm, cap) => {
    if (slotHost(vm).supports(cap)) return false
    json(res, 409, {
      ok: false,
      error: { code: 'remote_unsupported', message: '集群节点上的虚拟机暂不支持此操作' },
    })
    return true
  }
  const readBody = async (...args) => {
    const body = await ctx.readBody(...args)
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      // Platform validation belongs to each route, including restored Claude accounts.
    }
    return body
  }
  const readRawBody = (...args) => (ctx.readRawBody || defaultReadRawBody)(...args)
  const refreshCluster = ctx.refreshClusterSlotPayloads || refreshClusterSlotPayloads
  const requireAuth = (...args) => ctx.requireAuth(...args)
  const cfg = ctx.cfg
  const handleAccountCards = createAccountCardsHandler({ dataDir: cfg?.paths?.data, json, readBody })
  const routingConfigPath = ctx.routingConfigPath
  const stickyRouter = ctx.stickyRouter
  const accountQuota = ctx.accountQuota
  const proxyPool = ctx.proxyPool
  const apiKeyStore = ctx.apiKeyStore
  const panelUsers = ctx.panelUsers
  const requestLog = ctx.requestLog
  const vmTestSchedule = ctx.vmTestSchedule
  const backupService = ctx.backupService

  async function report(res, type, options) {
    if (backupService?.isRestoring)
      return json(res, 503, { ok: false, error: { message: '数据库正在恢复，请稍后重试' } })
    return json(res, 200, panel.ok(await readPanelReport(type, options)))
  }
  const stats = ctx.stats
  const persistRoutingPatch = (...args) => ctx.persistRoutingPatch(...args)
  const applyVmConcurrency = (...args) => ctx.applyVmConcurrency(...args)
  const applyVmRpm = (...args) => ctx.applyVmRpm(...args)
  const applyVmSessionSlots = (...args) => ctx.applyVmSessionSlots(...args)
  const inheritVmScheduling = (...args) => ctx.inheritVmScheduling(...args)
  const applyVmQuotaOverride = (...args) => ctx.applyVmQuotaOverride(...args)
  const initPoolRuntime = (...args) => ctx.initPoolRuntime(...args)
  const poolSchedulerConfig = (...args) => ctx.poolSchedulerConfig(...args)
  const requireSlotProxy = (...args) => ctx.requireSlotProxy(...args)
  const refreshWorkerCredentialForVm = (...args) => ctx.refreshWorkerCredentialForVm(...args)
  const fetchWorkerModels = (...args) => ctx.fetchWorkerModels(...args)
  function restoreSchedulableIfReady(vmId) {
    const vm = getVm(cfg.paths.project, vmId)
    if (!vmHasSchedulableCredential(vm, cfg.paths.project)) {
      setVmSchedulable(cfg.paths.project, vmId, false, 'no_credential')
      return
    }
    setVmSchedulable(cfg.paths.project, vmId, true)
  }

  async function browserProxyGuard(ids, res) {
    try {
      await assertBrowserProxyMutable(cfg.paths.project, ids)
      return true
    } catch (cause) {
      json(res, cause.status || 503, {
        ok: false,
        error: {
          code: cause.code || 'browser_environment_busy',
          message: cause.status ? cause.message : '无法核对 Docker 环境，请稍后重试',
        },
      })
      return false
    }
  }

  function fillTimezoneFromExit(id) {
    if (getVm(cfg.paths.project, id)?.browser_environment?.schema === 1)
      return syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, id)
    return fillVmTimezoneFromExit(cfg.paths.project, proxyPool, id)
  }

  /**
   * Geo-probe through the slot's real exit: its bound SOCKS5, or the local row
   * of the VPS that runs it (control plane, or the node's own route). A local
   * probe refreshes that row's geo, so the pool page shows the same answer.
   */
  async function probeVmExitGeo(vm) {
    const proxy = vm?.proxy || null
    if (!hasBoundExit(proxy)) return { ok: false, code: 'proxy_required', error: '槽位未绑定出口' }
    const blocked = proxyBlockedReason(proxy)
    if (blocked) return { ok: false, code: blocked, error: blocked }
    if (!isLocalEgressProxy(proxy)) {
      const url = boundProxyUrl(proxy)
      if (!url) return { ok: false, code: 'proxy_url_missing', error: 'bound proxy has no URL' }
      const r = await proxyPool.geoLookup(url, { timeoutMs: proxyPool.state?.config?.geo_timeout_ms })
      if (!r?.ok) return { ok: false, code: 'geo_lookup_failed', error: String(r?.error || 'geo lookup failed') }
      return { ok: true, via: 'socks5', proxy_id: proxy.id || null, geo: r.geo }
    }
    const host = slotHost(vm)
    const via = host.nodeId ? 'node' : 'local'
    if (!host.nodeId) {
      // A control-plane Codex slot leaves through the deployment proxy, not the host route.
      let hostUrl = ''
      try {
        hostUrl = host.localExitProxyUrl(vm) || ''
      } catch {}
      if (hostUrl) {
        const r = await proxyPool.geoLookup(hostUrl, { timeoutMs: proxyPool.state?.config?.geo_timeout_ms })
        if (!r?.ok) return { ok: false, code: 'geo_lookup_failed', error: String(r?.error || 'geo lookup failed') }
        return { ok: true, via: 'deploy_proxy', node_id: null, proxy_id: proxy.id || null, geo: r.geo }
      }
    }
    const rowId = localEgressIdForNode(host.nodeId)
    if (proxyPool.getProxyByIdWithAuth(rowId)) {
      const r = await proxyPool.detectGeo(rowId, { force: true })
      if (!r?.ok) return { ok: false, code: 'geo_lookup_failed', error: String(r?.error || 'geo lookup failed') }
      return { ok: true, via, node_id: host.nodeId || null, proxy_id: rowId, geo: r.geo }
    }
    // Local egress never seeded as a row: look up over the host's route directly.
    let url
    try {
      url = host.localExitProxyUrl(vm)
    } catch (err) {
      return { ok: false, code: err?.code || 'node_egress_unavailable', error: String(err?.message || err) }
    }
    const r = await proxyPool.exitGeo(host.nodeId ? `node:${host.nodeId}` : 'local', url, { detect: true, force: true })
    if (!r?.ok) return { ok: false, code: 'geo_lookup_failed', error: String(r?.error || 'geo lookup failed') }
    return { ok: true, via, node_id: host.nodeId || null, proxy_id: proxy.id || null, geo: r.geo }
  }

  async function bringUpImportedVm(id) {
    let vm = getVm(cfg.paths.project, id)
    let startError = null
    if (!vm) return { start_error: 'vm not found', official_cc_bootstrap: null, probe: null }
    if (!hasBoundExit(vm.proxy)) {
      startError = 'no_exit'
    } else {
      const boot = await startSlotReady(vm, cfg.paths.project, { routing: ctx.routingConfig })
      vm = getVm(cfg.paths.project, id) || vm
      if (!boot?.ok) {
        startError = boot?.error || boot?.reason || 'runtime start failed'
        vm =
          patchVmRecord(cfg.paths.project, id, {
            status: 'error',
            schedulable: false,
            schedule_disabled_reason: String(startError).slice(0, 240),
          }) || vm
      } else {
        vm = patchVmRecord(cfg.paths.project, id, { status: 'running' }) || vm
      }
    }
    vm = getVm(cfg.paths.project, id) || vm
    const probed = await panel.buildProbeOne({ cfg, accountQuota, id, routingConfig: ctx.routingConfig })
    const probe = probed?.status
      ? { ok: false, error: probed.body?.error?.message || probed.body?.error?.code || 'probe_failed' }
      : { ok: probed?.data?.ok !== false, source: probed?.data?.source || null }
    return { start_error: startError, probe }
  }

  async function handleVmTestSchedule(req, res, id) {
    if (!isValidVmId(id)) {
      return json(res, 400, { ok: false, error: { code: 'invalid_vm_id', message: 'invalid vm id' } })
    }
    if (!getVm(cfg.paths.project, id)) {
      return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'vm not found' } })
    }
    if (req.method === 'GET') {
      return json(res, 200, panel.ok({ schedule: vmTestSchedule.get(id) }))
    }
    if (req.method === 'DELETE') {
      vmTestSchedule.remove(id)
      return json(res, 200, panel.ok({ schedule: null }))
    }
    let body
    try {
      body = await readBody(req, 64 * 1024)
    } catch (error) {
      return json(res, 400, {
        ok: false,
        error: { code: 'invalid_request', message: String(error?.message || 'invalid JSON body') },
      })
    }
    try {
      return json(res, 200, panel.ok({ schedule: vmTestSchedule.save(id, body) }))
    } catch (error) {
      const typed = error instanceof VmTestScheduleError
      return json(res, typed ? error.status : 500, {
        ok: false,
        error: {
          code: error?.code || 'test_schedule_save_failed',
          message: String(error?.message || error),
        },
      })
    }
  }

  async function handleVmTestScheduleDefault(req, res) {
    if (req.method === 'GET') {
      return json(res, 200, panel.ok({ schedule: vmTestSchedule.getDefaultTemplate() }))
    }
    let body
    try {
      body = await readBody(req, 16 * 1024)
    } catch (error) {
      return json(res, 400, {
        ok: false,
        error: { code: 'invalid_request', message: String(error?.message || 'invalid JSON body') },
      })
    }
    try {
      if (body == null || body.schedule == null) {
        vmTestSchedule.clearDefaultTemplate()
        return json(res, 200, panel.ok({ schedule: null }))
      }
      return json(res, 200, panel.ok({ schedule: vmTestSchedule.saveDefaultTemplate(body.schedule) }))
    } catch (error) {
      const typed = error instanceof VmTestScheduleError
      return json(res, typed ? error.status : 500, {
        ok: false,
        error: {
          code: error?.code || 'test_schedule_default_failed',
          message: String(error?.message || error),
        },
      })
    }
  }

  async function handleVmTestScheduleSync(req, res) {
    let body
    try {
      body = await readBody(req, 256 * 1024)
    } catch (error) {
      return json(res, 400, {
        ok: false,
        error: { code: 'invalid_request', message: String(error?.message || 'invalid JSON body') },
      })
    }
    const ident = panelIdentity(req)
    let vmIds = body?.vm_ids
    if (body?.scope === 'all' && ident.role === 'user') {
      const ownerId = normalizeOwnerId(req.panelUserId)
      vmIds = listVms(cfg.paths.project)
        .filter((vm) => vmOwnerId(vm) === ownerId)
        .map((vm) => vm.id)
      body = { ...body, scope: 'ids', vm_ids: vmIds }
    } else if (body?.scope === 'ids' && ident.role === 'user') {
      const ownerId = normalizeOwnerId(req.panelUserId)
      vmIds = (Array.isArray(body.vm_ids) ? body.vm_ids : [])
        .map((id) => String(id || '').trim())
        .filter((id) => {
          const vm = getVm(cfg.paths.project, id)
          return vm && vmOwnerId(vm) === ownerId
        })
      body = { ...body, vm_ids: vmIds }
    }
    try {
      const result = vmTestSchedule.syncSchedules({
        scope: body?.scope,
        vmIds: body?.vm_ids,
        schedule: body?.schedule,
        test: body?.test ?? null,
      })
      return json(res, 200, panel.ok(result))
    } catch (error) {
      const typed = error instanceof VmTestScheduleError
      return json(res, typed ? error.status : 500, {
        ok: false,
        error: {
          code: error?.code || 'test_schedule_sync_failed',
          message: String(error?.message || error),
        },
      })
    }
  }

  function normalizePanelApiKeyInput(body = {}, req) {
    const normalized = { ...body }
    if (panelIdentity(req).role !== 'admin') {
      delete normalized.user_id
      delete normalized.group_id
      delete normalized.vm_pool_id
    }
    const hasRequestQuota = Object.prototype.hasOwnProperty.call(body, 'quota_requests')
    const hasLegacyQuota = Object.prototype.hasOwnProperty.call(body, 'quota')
    const hasUsdQuota = Object.prototype.hasOwnProperty.call(body, 'quota_usd')
    delete normalized.quota
    delete normalized.quota_usd
    if (hasRequestQuota || hasLegacyQuota) {
      normalized.quota_requests = hasRequestQuota ? body.quota_requests : body.quota
    }
    if (hasUsdQuota) normalized.quota = body.quota_usd
    return normalized
  }

  function isApiCategory(value) {
    return (
      String(value || '')
        .trim()
        .toLowerCase() === 'api'
    )
  }

  /** Slots a key may be scoped to; a tenant's foreign slots read as missing. */
  function keyScopeVms(req) {
    const ident = panelIdentity(req)
    return filterVmsForPanel(listVms(cfg.paths.project), { role: ident.role, userId: req.panelUserId })
  }

  function rulesFile() {
    return path.join(cfg.paths.root, 'config', 'intercept-rules.json')
  }

  function reloadRules() {
    try {
      const data = JSON.parse(fs.readFileSync(rulesFile(), 'utf8'))
      cfg.intercept.rules = Array.isArray(data) ? data : data.rules || []
    } catch {
      cfg.intercept.rules = []
    }
    return cfg.intercept.rules
  }

  function distillFile() {
    return path.join(cfg.paths.root, 'config', 'distill-rules.json')
  }

  function reloadDistill() {
    cfg.distill = loadDistillRules(distillFile())
    return cfg.distill
  }

  function refusalGuardSnapshot() {
    const settings = new SettingsRepo()
    const repo = new RefusalGuardsRepo()
    const devices = new RefusalDeviceBlocksRepo()
    const read = (key, fallback) => settings.get(key, fallback)
    return {
      ...refusalGuardPolicy(read),
      count: repo.count(),
      items: repo.list(),
      device_count: devices.count(),
      devices: devices.list(),
    }
  }

  /**
   * Account scope chips for the risk page: one entry per live platform+plan,
   * plus any selected pair that currently has no slot.
   */
  function jevScopeInventory(selectedKeys = []) {
    let vms = []
    try {
      vms = listVms(cfg.paths.project)
    } catch {
      vms = []
    }
    const inventory = buildScopeInventory(
      vms.map((vm) => ({ ...vm, quota: panel.findAccount(accountQuota, vm)?.unified || null })),
      selectedKeys,
    )
    return {
      ...inventory,
      account_type_options: [],
      account_plan_type_options: [],
    }
  }

  function jevInterceptSnapshot() {
    let config
    try {
      const settings = new SettingsRepo()
      config = publicJevConfig(readJevConfig((key, fallback) => settings.get(key, fallback)))
    } catch {
      config = publicJevConfig(null)
    }
    return { ...config, account_scope: jevScopeInventory(config.account_platform_plans) }
  }

  function activateVmSlot(id) {
    setActiveVm(cfg.paths.project, id)
    reloadActiveVm(cfg)
    const vm = getVm(cfg.paths.project, id)
    accountQuota.ensure({
      account_id: vm?.account_uuid || vm?.claude?.account_uuid || id,
      vm_id: id,
      email: vm?.email || vm?.codex?.email || vm?.claude?.email || null,
      type: normalizeCredentialMode(vm?.claude?.mode),
      max_concurrency: vm?.policy?.maxConcurrency || 2,
      max_rpm: vm?.policy?.maxRpm ?? 0,
    })
    return {
      ok: true,
      active_vm: id,
      runtime: GATEWAY_CAPABILITIES.runtime,
      kernel: GATEWAY_CAPABILITIES.kernel,
    }
  }

  function workerExecForVm(id) {
    const vm = getVm(cfg.paths.project, id)
    if (!vm) return null
    return {
      vmId: id,
      accountId: vm.claude?.account_uuid || id,
      vm,
      homeDir: path.join(cfg.paths.project, 'vms', id, 'cli-home'),
      vmPath: path.join(cfg.paths.project, 'vms', `${id}.json`),
    }
  }

  async function panelKernelHealth({ id }) {
    const exec = workerExecForVm(id)
    const vm = exec?.vm || getVm(cfg.paths.project, id)
    if (!exec || !vm) {
      const missing = { reachable: false, status: null, error_code: 'vm_not_found' }
      return { go: missing, rust: missing }
    }

    const health = await codexKernelHealth(exec, { timeoutMs: 600 })
    return {
      codex: {
        ...toPublicKernelHealth(health, 'codex'),
        proxy_ok: health?.proxy_ok ?? null,
        accounts: health?.accounts ?? null,
        vm_id: health?.vm_id || id,
      },
    }
  }

  function vmWithSlotPolicyPatch(vm, patch) {
    const desired = structuredClone(vm)
    if (Object.prototype.hasOwnProperty.call(patch, 'inference_engine')) {
      if (patch.inference_engine) desired.inference_engine = patch.inference_engine
      else delete desired.inference_engine
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'persona_preset')) {
      if (patch.persona_preset) desired.persona_preset = patch.persona_preset
      else delete desired.persona_preset
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'dataplane')) {
      if (patch.dataplane) desired.dataplane = patch.dataplane
      else delete desired.dataplane
    }
    return desired
  }

  async function applySlotPolicyWithRuntime(id, patch) {
    const current = getVm(cfg.paths.project, id)
    if (!current) return { ok: false, id, code: 'vm_not_found', error: 'vm not found' }
    const desired = vmWithSlotPolicyPatch(current, patch)
    const previousEngine = resolveInferenceEngine(current, ctx.routingConfig)
    const targetEngine = resolveInferenceEngine(desired, ctx.routingConfig)
    const previousDataplane = resolveKernelDataplane(current, ctx.routingConfig)
    const targetDataplane = resolveKernelDataplane(desired, ctx.routingConfig)
    let switched = null
    if (Object.prototype.hasOwnProperty.call(patch, 'inference_engine') && previousEngine !== targetEngine) {
      switched = await switchSlotInferenceEngine(desired, cfg.paths.project, targetEngine)
      if (!switched.ok) {
        return { ok: false, id, code: switched.code || 'engine_switch_failed', error: switched.error, switch: switched }
      }
    }
    try {
      const saved = persistSlotEnginePolicy(cfg.paths.project, id, patch)
      if (!saved) return { ok: false, id, code: 'vm_not_found', error: 'vm not found' }
      if (
        !isCodexVm(saved) &&
        (Object.prototype.hasOwnProperty.call(patch, 'persona_preset') || previousDataplane !== targetDataplane)
      ) {
        if (previousDataplane !== targetDataplane) {
          const laid = materializeSlotDataplane(cfg.paths.project, saved, targetDataplane || 'wrap')
          if (!laid.ok) {
            persistSlotEnginePolicy(cfg.paths.project, id, { dataplane: current.dataplane || '' })
            return { ok: false, id, code: laid.code || 'dataplane_materialize_failed', error: laid.error }
          }
        }
        writeKernelConfig(cfg.paths.project, saved, { routing: ctx.routingConfig })
        if (previousDataplane !== targetDataplane && saved.status === 'running') {
          const exec = slotExec(cfg.paths.project, saved)
          const restarted = await restartRustKernel(exec).catch((e) => ({
            ok: false,
            error: String(e?.message || e).slice(0, 200),
          }))
          if (!restarted?.ok) {
            return {
              ok: false,
              id,
              code: 'kernel_restart_failed',
              error: restarted?.error || 'kernel restart failed',
            }
          }
        }
      }
      return {
        ok: true,
        id,
        vm: saved,
        configured_engine: saved.inference_engine || null,
        resolved_engine: resolveInferenceEngine(saved, ctx.routingConfig),
        dataplane: saved.dataplane || null,
        resolved_dataplane: resolveKernelDataplane(saved, ctx.routingConfig),
        active_engine: switched?.active_engine || targetEngine,
        runtime: switched?.runtime || null,
      }
    } catch (error) {
      let rollback = null
      if (switched) rollback = await switchSlotInferenceEngine(current, cfg.paths.project, previousEngine)
      return {
        ok: false,
        id,
        code: rollback && !rollback.ok ? 'engine_switch_rollback_failed' : 'engine_persist_failed',
        error: String(error?.message || error),
        rollback,
      }
    }
  }

  function projectSlotKernelConfig(vm) {
    if (!vm?.id || isCodexVm(vm)) return null
    const full = getVm(cfg.paths.project, vm.id) || vm
    return writeKernelConfig(cfg.paths.project, full, {
      routing: ctx.routingConfig,
      timezone: full.timezone,
    })
  }

  function restoreRoutingRuntime(previous) {
    ctx.routingConfig = previous
    setManualScheduleWins(ctx.routingConfig.pool?.manual_schedule_wins)
    ctx.healthMonitor?.setConfig(ctx.routingConfig.health_probe)
    ctx.usageProbeMonitor?.setConfig(ctx.routingConfig.usage_probe)
    ctx.notifyMonitor?.setConfig(ctx.routingConfig.notify)
    if (ctx.routingConfig.logging) {
      requestLog.setConfig({
        mode: ctx.routingConfig.logging.mode,
        retainDays: ctx.routingConfig.logging.retain_days,
        debugRetainDays: ctx.routingConfig.logging.debug_retain_days,
        maxMb: ctx.routingConfig.logging.max_mb,
        mutedErrorClasses: ctx.routingConfig.logging.muted_error_classes,
      })
    }
    stickyRouter.reloadConfig(ctx.routingConfig)
    accountQuota.reloadConfig(ctx.routingConfig)
    ctx.poolScheduler?.reloadConfig?.(poolSchedulerConfig())
  }

  async function prepareInheritedInferenceEngine(body) {
    if (!body?.inference) return { ok: true, changed: false, items: [] }
    const previous = normalizeInferenceConfig(ctx.routingConfig.inference || {}).engine
    const target = normalizeInferenceConfig({ ...(ctx.routingConfig.inference || {}), ...body.inference }).engine
    if (previous === target) return { ok: true, changed: false, items: [] }
    const previousRoutingConfig = structuredClone(ctx.routingConfig)
    return switchInheritedInferenceEngines({
      projectRoot: cfg.paths.project,
      previousEngine: previous,
      targetEngine: target,
      commit: () => {
        try {
          return persistRoutingPatch(body)
        } catch (error) {
          restoreRoutingRuntime(previousRoutingConfig)
          if (body.pool || body.failover) initPoolRuntime()
          throw error
        }
      },
    })
  }

  async function oauthStatusWithWorker(id = null) {
    const vmId = id || getActiveVmId(cfg.paths.project)
    const exec = workerExecForVm(vmId)
    if (!exec) return { ok: false, vm_id: vmId, error: 'vm_not_found' }
    const health = await rustKernelHealth(exec)
    return {
      ok: !!health.ok,
      vm_id: vmId,
      refresh_owner: 'go-slot-worker',
      proxy_required: true,
      worker: health,
      credential: health.credential || null,
    }
  }

  return async function handlePanel(req, res, url) {
    const p = url.pathname
    if (!p.startsWith('/admin') && !p.startsWith('/api/panel')) return false

    if (p.startsWith('/admin')) {
      if (!requireAuth(req, res)) return true
      if (panelIdentity(req).role !== 'admin') {
        json(
          res,
          403,
          makeError({
            type: ErrorType.PERMISSION,
            code: 'forbidden',
            message: 'Admin routes require an administrator',
            status: 403,
          }).body,
        )
        return true
      }
    }
    if (p === '/admin/models/refresh') return false

    if (p === '/admin/routing' && req.method === 'GET') {
      if (!requireAuth(req, res)) return
      return json(res, 200, {
        routing: publicRoutingNotify(ctx.routingConfig),
        sticky: stickyRouter.stats(),
        pool: ctx.poolScheduler.snapshot(),
        account_runtime: ctx.runtimeRepo.list(),
      })
    }
    if (p === '/admin/routing' && (req.method === 'PUT' || req.method === 'POST')) {
      if (!requireAuth(req, res)) return
      const body = await readBody(req, cfg.limits.max_body_bytes)
      let applied
      try {
        applied = persistRoutingPatch(body)
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: error.code || 'invalid_openai_quota',
              message: error.message,
            },
          })
        }
        throw error
      }
      return json(res, 200, {
        ok: true,
        routing: publicRoutingNotify(ctx.routingConfig),
        applied_concurrency: applied.concurrency,
        applied_rpm: applied.rpm,
      })
    }
    if (p === '/admin/quota' && req.method === 'GET') {
      if (!requireAuth(req, res)) return
      return json(res, 200, accountQuota.snapshot())
    }

    // ---- Multi-VM + usage management ----
    if (req.method === 'GET' && p === '/admin/vms') {
      if (!requireAuth(req, res)) return
      const active = getActiveVmId(cfg.paths.project)
      const vms = listVms(cfg.paths.project, ctx.routingConfig).map((v) => ({ ...v, active: v.id === active }))
      return json(res, 200, { vms, active_vm: active, total: vms.length })
    }
    if (req.method === 'GET' && p.startsWith('/admin/vms/') && !p.includes('/probe') && !p.endsWith('/activate')) {
      if (!requireAuth(req, res)) return
      const id = p.split('/')[3]
      const vm = getVm(cfg.paths.project, id)
      if (!vm) return json(res, 404, { error: { message: 'vm not found' } })
      return json(res, 200, {
        vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
        active: getActiveVmId(cfg.paths.project) === id,
      })
    }
    if (req.method === 'POST' && /^\/admin\/vms\/[^/]+\/activate$/.test(p)) {
      if (!requireAuth(req, res)) return
      const id = p.split('/')[3]
      if (!getVm(cfg.paths.project, id)) return json(res, 404, { error: { message: 'vm not found' } })
      return json(res, 200, activateVmSlot(id))
    }
    if (req.method === 'POST' && /^\/admin\/vms\/[^/]+\/probe$/.test(p)) {
      if (!requireAuth(req, res)) return
      const id = p.split('/')[3]
      const hop = (await readBody(req, 4096).catch(() => ({})))?.hop !== false
      const result = await panel.buildProbeOne({ cfg, accountQuota, id, hop, routingConfig: ctx.routingConfig })
      if (result.status) return json(res, result.status, result.body)
      return json(res, 200, { vm_id: id, account_uuid: result.data?.account_uuid, probe: result.data })
    }
    if (req.method === 'POST' && p === '/admin/vms/probe-all') {
      if (!requireAuth(req, res)) return
      const hop = (await readBody(req, 4096).catch(() => ({})))?.hop === true
      const result = await panel.buildProbeAll({ cfg, accountQuota, hop, routingConfig: ctx.routingConfig })
      return json(res, 200, result)
    }
    if (req.method === 'GET' && p === '/admin/usage/summary') {
      if (!requireAuth(req, res)) return
      const snap = accountQuota.snapshot()
      const vms = listVms(cfg.paths.project, ctx.routingConfig)
      const accounts = snap.accounts || []
      const max5 = Math.max(0, ...accounts.map((a) => Number(a.unified?.['5h']?.utilization || 0)))
      const max7 = Math.max(0, ...accounts.map((a) => Number(a.unified?.['7d']?.utilization || 0)))
      const sumTokensIn = accounts.reduce((s, a) => s + (a.tokens_in || 0), 0)
      const sumTokensOut = accounts.reduce((s, a) => s + (a.tokens_out || 0), 0)
      const sumReq = accounts.reduce((s, a) => s + (a.requests || 0), 0)
      const nearLimit = accounts.filter(
        (a) =>
          Number(a.unified?.['5h']?.utilization || 0) >= snap.safety_ratio ||
          Number(a.unified?.['7d']?.utilization || 0) >= snap.safety_ratio,
      )
      return json(res, 200, {
        safety_ratio: snap.safety_ratio,
        vm_count: vms.length,
        account_count: accounts.length,
        totals: {
          requests: sumReq,
          tokens_in: sumTokensIn,
          tokens_out: sumTokensOut,
          peak_5h_utilization: max5,
          peak_7d_utilization: max7,
          near_limit_count: nearLimit.length,
        },
        accounts,
        vms,
      })
    }

    // ========== Panel login (public) ==========
    if (req.method === 'POST' && p === '/api/panel/login') {
      const body = await readBody(req, 4096)
      const username = body.username || body.user || body.u || ''
      const password = body.password || body.pass || body.p || ''
      const authed = verifyPanelLogin(username, password)
      if (!authed) {
        return json(res, 401, { ok: false, error: { message: '用户名或密码错误', type: 'auth' } })
      }
      if (authed.source === 'env') {
        try {
          panelUsers.bootstrapFromEnv({ username: authed.username, password })
        } catch {}
      }
      const token = createPanelSession(authed.username, { role: authed.role })
      const secure = panelCookieSecure(req)
      res.setHeader('Set-Cookie', panelSessionCookie(token, { secure }))
      const me = { user: authed.username, role: authed.role }
      return json(res, 200, {
        ok: true,
        token,
        user: me.user,
        role: me.role,
        views: mePayload({ panelUser: me.user, panelRole: me.role }).views,
        capabilities: mePayload({ panelUser: me.user, panelRole: me.role }).capabilities,
        expires_in: 7 * 24 * 3600,
      })
    }
    if (req.method === 'POST' && p === '/api/panel/logout') {
      const tok = extractPanelToken(req)
      if (tok) revokePanelSession(tok)
      const secure = panelCookieSecure(req)
      res.setHeader('Set-Cookie', clearPanelSessionCookie({ secure }))
      return json(res, 200, { ok: true })
    }

    if (p.startsWith('/api/panel')) {
      if (!requireAuth(req, res)) return
      // Managed client keys may only call protocol endpoints — never panel/admin.
      // Only panel session or master KIN_API_KEY may administer.
      const isPanelOperator = !!req.panelUser || req.apiKeyKind === 'master'
      if (!isPanelOperator) {
        return json(
          res,
          403,
          makeError({
            type: ErrorType.PERMISSION,
            code: 'forbidden',
            message: 'Panel requires admin login or master API key',
            status: 403,
          }).body,
        )
      }
      if (req.method === 'GET' && p === '/api/panel/me') {
        const me = mePayload(req)
        const version = runningVersion
        const payload = { ...me, version }
        return json(res, 200, { ok: true, ...payload, data: payload })
      }
      const gate = authorizePanelRoute(req.method, p, panelIdentity(req).role)
      if (!gate.ok) {
        return json(
          res,
          403,
          makeError({
            type: ErrorType.PERMISSION,
            code: gate.code || 'forbidden',
            message: gate.message || '当前权限无法执行此操作',
            status: 403,
          }).body,
        )
      }
      if (/^\/api\/panel\/account-cards(?:\/|$)/.test(p))
        return handleAccountCards(req, res, url)
      if (
        denyIfUserMissesVm(req, res, {
          projectRoot: cfg.paths.project,
          json,
          path: p,
        }) ||
        denyIfUserMissesProxy(req, res, { proxyPool, json, path: p })
      ) {
        return true
      }
      if (/^\/api\/panel\/(?:api-endpoints|vm-pools)(?:\/|$)/.test(p))
        return json(res, 410, { ok: false, error: { code: 'feature_retired', message: '此功能已停用' } })
      if (req.method === 'GET' && p === '/api/panel/browser-options')
        return json(res, 200, {
          ok: true,
          data: { kernels: browserCatalog(cfg.paths.project).map(({ image, binary, ...v }) => v) },
        })
      if (req.method === 'POST' && p === '/api/panel/browser-hardware-draft')
        return json(res, 200, { ok: true, data: randomHardwareDraft() })
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/browser\/enable$/.test(p)) {
        const id = p.split('/')[4]
        const input = await readBody(req, 4096)
        try {
          const vm = await withVmLock(path.join(cfg.paths.project, 'vms', id + '.json'), async () => {
            const current = getVm(cfg.paths.project, id)
            if (!current) throw Object.assign(new Error('账号不存在'), { status: 404 })
            return stageLegacyDockerBrowser(cfg.paths.project, current, input, proxyPool)
          })
          return json(res, 200, panel.ok({ vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig) }))
        } catch (cause) {
          return json(res, cause.status || 503, { ok: false, error: {
            code: cause.code || 'browser_enable_failed', message: cause.status ? cause.message : '无法启用 Docker 浏览器',
          } })
        }
      }
      if (/^\/api\/panel\/vms\/[^/]+\/browser\//.test(p))
        return handleDockerBrowserRoute(req, res, url, {
          root: cfg.paths.project,
          json,
          routing: ctx.routingConfig,
          owner: req.apiKeyKind === 'master' ? 'master' : 'user:' + (req.panelUserId || panelIdentity(req).user),
          readBody,
        })
      if (/^\/api\/panel\/vms\/[^/]+\/oauth\/login\//.test(p))
        return json(res, 410, { ok: false, error: { code: 'use_docker_login', message: '请从 Docker 窗口启动官方登录' } })
      if (req.method === 'GET' && p === '/api/panel/vms/capacity' && ctx.residentAccounts) {
        const ident = panelIdentity(req)
        const visible = filterVmsForPanel(listVms(cfg.paths.project, ctx.routingConfig),
          { role: ident.role, userId: req.panelUserId }).filter((vm) => vm.codex_backend === 'official_native')
        const model = url.searchParams.get('model')?.trim() || ''
        if (model.length > 200)
          return json(res, 400, { ok: false, error: { message: '模型名称不得超过 200 字符' } })
        return json(res, 200, panel.ok(ctx.residentAccounts.capacity(visible, url.searchParams.get('refresh') === '1', model)))
      }
      if (req.method === 'PUT' && /^\/api\/panel\/vms\/[^/]+\/codex-dispatch$/.test(p)) {
        if (panelIdentity(req).role !== 'admin')
          return json(res, 403, { ok: false, error: { message: '仅管理员可修改调度设置' } })
        const id = p.split('/')[4]
        const input = await readBody(req, 4096)
        const vm = isValidVmId(id) && getVm(cfg.paths.project, id)
        if (!vm || !isCodexVm(vm) || vm.codex_backend !== 'official_native')
          return json(res, 404, { ok: false, error: { message: '找不到官方 Codex 账号' } })
        let settings
        try {
          settings = validateDispatch(input, vm)
        } catch (error) {
          return json(res, 400, { ok: false, error: { message: error.message } })
        }
        try {
          const saved = patchVmRecord(cfg.paths.project, id, { codex_dispatch: settings })
          if (!saved) throw new Error('missing_vm')
          syncCodexQuotaSchedule(cfg.paths.project, saved, { policy: ctx.routingConfig?.codex?.quota })
          wakeOpenAIWaiter(id)
          return json(res, 200, panel.ok(settings))
        } catch (error) {
          console.warn('[codex-dispatch] save failed', { code: error.code || error.name })
          return json(res, 503, { ok: false, error: { message: '保存账号设置失败，请刷新后核对' } })
        }
      }
      if (req.method === 'PUT' && /^\/api\/panel\/vms\/[^/]+\/message-schedule$/.test(p)) {
        const id = p.split('/')[4]
        if (!getVm(cfg.paths.project, id)) return json(res, 404, { ok: false, error: { message: '账号不存在' } })
        const input = await readBody(req, 64 * 1024)
        try {
          const schedule = normalizeMessageSchedule(input)
          patchVmRecord(cfg.paths.project, id, (vm) => {
            vm.message_schedule = schedule.enabled ? schedule : { ...vm.message_schedule, enabled: false }
          })
          return json(res, 200, panel.ok(getVm(cfg.paths.project, id)?.message_schedule || schedule))
        } catch (error) { return json(res, 400, { ok: false, error: { message: error.message } }) }
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/cooldown$/.test(p)) {
        const id = p.split('/')[4]
        const { reason } = await readBody(req, 4096) || {}
        const vm = getVm(cfg.paths.project, id)
        if (!vm || !isCodexVm(vm)) return json(res, 404, { ok: false, error: { message: '账号不存在' } })
        const now = Date.now()
        let patch
        if (reason === 'maintenance' || reason === 'resume') {
          patch = { maintenance: reason === 'maintenance' }
        } else if (reason === 'manual') {
          patch = { manual_cooldown: { reason, until: null } }
        } else if (reason === 'protection') {
          return json(res, 400, { ok: false, error: { message: '新登录或重新登录后保护三小时。5h 用量达 70% 时，重置后冷却整个下一窗口' } })
        } else if (reason === 'degraded') {
          if (accountHealthOf(vm)?.status === 'login_required')
            return json(res, 409, { ok: false, error: { message: '账号需要重新登录' } })
          patch = { resident_protection: clearResidentProtection(vm.resident_protection, now), account_health: {
            status: 'degraded',
            reason: '手动标记降智，等待复测',
            trigger: 'manual',
            revision: randomUUID(),
            updated_at: new Date(now).toISOString(),
            next_test_at: nextDegradedTestAt(ctx.routingConfig.codex?.account_testing, now),
          } }
        } else {
          return json(res, 400, { ok: false, error: { message: '冷却类型无效' } })
        }
        patchVmRecord(cfg.paths.project, id, patch)
        if (reason === 'resume') wakeOpenAIWaiter(id)
        return json(res, 200, panel.ok(patch))
      }
      if ((req.method === 'GET' || req.method === 'PUT') && p === '/api/panel/onboarding') {
        if (req.method === 'PUT') {
          const body = await readBody(req, 4096).catch(() => ({}))
          if (body?.action === 'profile' && panelIdentity(req).role !== 'admin') {
            return json(res, 403, {
              ok: false,
              error: { code: 'forbidden', message: '当前权限无法执行此操作' },
            })
          }
          try {
            const settings = new SettingsRepo()
            const user = onboardingUserOf(req)
            const state = loadOnboardingState(settings)
            let next
            if (body?.action === 'profile') {
              applyUsageProfile({
                mode: body?.mode,
                persistRouting: (patch) => persistRoutingPatch(patch),
                settings,
                distillFile: distillFile(),
                setDistill: (rules) => {
                  cfg.distill = rules
                },
              })
              next = setOnboardingProfile(state, user, body?.mode)
            } else {
              next = applyOnboardingAction(state, user, body?.action)
            }
            saveOnboardingState(settings, next)
          } catch (e) {
            if (e.code === 'invalid_action' || e.code === 'invalid_profile') {
              return json(res, 400, {
                ok: false,
                error: { message: String(e.message || e), code: e.code },
              })
            }
            throw e
          }
        }
        return json(res, 200, panel.ok(onboardingPayloadFor(req, ctx)))
      }
      if (p.startsWith('/api/panel/cluster/')) return ctx.clusterRoutes.handle(req, res, url)
      if (req.method === 'GET' && p === '/api/panel/database/metrics') {
        const snapshot = snapshotDatabaseMetrics({
          db: getDb(),
          dbPath: getDbPath(),
          usageCache: getUsageCache(),
        })
        return json(res, 200, panel.ok(snapshot))
      }
      if (req.method === 'GET' && p === '/api/panel/version') {
        const status = await buildUpdateStatus({
          projectRoot: cfg?.paths?.project,
          currentVersion: runningVersion,
        })
        return json(res, 200, panel.ok(status))
      }
      if (req.method === 'GET' && p === '/api/panel/changelog') {
        const current = runningVersion
        const entries = loadChangelog(cfg?.paths?.project)
        return json(res, 200, panel.ok({ current, current_tag: `v${current}`, entries }))
      }
      if (req.method === 'POST' && p === '/api/panel/update') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const result = await startHostUpgrade({
          projectRoot: cfg?.paths?.project,
          currentVersion: runningVersion,
          confirm: body?.confirm === true,
          version: body?.version,
          revision: body?.revision,
        })
        if (result.error) {
          return json(res, result.status, {
            ok: false,
            error: result.error,
            data: result.data || null,
          })
        }
        return json(res, result.status, panel.ok(result.data))
      }
      if (req.method === 'GET' && p === '/api/panel/users') {
        return json(res, 200, panel.ok({ items: panelUsers.list() }))
      }
      if (req.method === 'POST' && p === '/api/panel/users') {
        const body = await readBody(req, 8192).catch(() => ({}))
        try {
          const rec = panelUsers.create({
            username: body.username || body.user,
            password: body.password || body.pass,
            role: body.role || 'user',
            enabled: body.enabled !== false,
            vm_create_quota: body.vm_create_quota,
          })
          return json(res, 201, panel.ok({ item: publicUserView(rec) }))
        } catch (e) {
          const status = e.code === 'username_exists' ? 409 : 400
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'create_failed' },
          })
        }
      }
      if (req.method === 'PATCH' && /^\/api\/panel\/users\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const body = await readBody(req, 8192).catch(() => ({}))
        try {
          const before = panelUsers.getById(id)
          const rec = panelUsers.update(id, body || {}, { actorId: req.panelUserId })
          if (!rec) return json(res, 404, { ok: false, error: { message: 'user not found' } })
          // Sessions cache the role from login time, so a role or enable change must log them out.
          if (before && (before.role !== rec.role || !!before.enabled !== !!rec.enabled)) {
            revokePanelSessionsForUser(rec.username)
          } else if (body?.password) {
            revokePanelSessionsForUser(rec.username, { exceptToken: extractPanelToken(req) })
          }
          return json(res, 200, panel.ok({ item: publicUserView(rec) }))
        } catch (e) {
          const status = e.code === 'last_admin' || e.code === 'self_disable' ? 409 : 400
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'update_failed' },
          })
        }
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/users\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const existing = panelUsers.getById(id)
        try {
          const ok = panelUsers.remove(id, { actorId: req.panelUserId })
          if (!ok) return json(res, 404, { ok: false, error: { message: 'user not found' } })
          if (existing?.username) revokePanelSessionsForUser(existing.username)
          return json(res, 200, { ok: true, deleted: id })
        } catch (e) {
          const status = e.code === 'last_admin' || e.code === 'self_delete' ? 409 : 400
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'delete_failed' },
          })
        }
      }
      if (req.method === 'GET' && p === '/api/panel/api-keys') {
        const snap = apiKeyStore.snapshot()
        if (panelIdentity(req).role === 'user') {
          const mine = (snap.keys || []).filter(
            (k) => normalizeOwnerId(k.user_id) === normalizeOwnerId(req.panelUserId),
          )
          return json(res, 200, {
            ok: true,
            total: mine.length,
            active: mine.filter((k) => k.status === 'active').length,
            keys: mine,
          })
        }
        return json(res, 200, { ok: true, ...snap })
      }
      if (req.method === 'GET' && /^\/api\/panel\/api-keys\/[^/]+\/stats$/.test(p)) {
        const id = p.split('/')[4]
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        const rec = apiKeyStore.getById(id)
        if (!rec) return json(res, 404, { ok: false, error: { message: 'api key not found' } })
        const usage_stats = requestLog?.keyUsageStats?.({ apiKeyId: id, days: 30 }) || null
        return json(res, 200, { ok: true, item: publicKeyView(rec, { reveal: false }), usage_stats })
      }
      if (req.method === 'POST' && p === '/api/panel/api-keys') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const ident = panelIdentity(req)
        if (body?.vm_pool_id || isApiCategory(body?.category) || body?.group_type === 'anthropic')
          return json(res, 410, { ok: false, error: { code: 'feature_retired', message: '此密钥类别或账号池已停用' } })
        const input = normalizePanelApiKeyInput(body, req)
        try {
          const scopeInput = { group_type: body?.group_type, allowed_vms: body?.allowed_vms }
          if (ident.role === 'admin' && Object.prototype.hasOwnProperty.call(body || {}, 'vm_pool_id')) {
            scopeInput.vm_pool_id = body.vm_pool_id
          }
          const scope = normalizeKeyScope(scopeInput)
          const pools = vmPoolsFor(apiKeyStore.db)
          if (scope.vm_pool_id) assertVmPoolExists(pools, scope.vm_pool_id)
          else assertVmScope(keyScopeVms(req), scope)
          const defaultConc = Number(
            ctx.routingConfig?.concurrency?.default_key_concurrency ??
              ctx.routingConfig?.concurrency?.default_max_per_account ??
              20,
          )
          const rec = apiKeyStore.create({
            name: body?.name,
            key: body?.key || body?.custom_key || undefined,
            category: body?.category,
            user_id:
              panelIdentity(req).role === 'user' ? req.panelUserId || null : body?.user_id || req.panelUserId || null,
            group_id: input.group_id,
            group_type: scope.group_type,
            allowed_vms: scope.allowed_vms,
            vm_pool_id: scope.vm_pool_id,
            max_concurrency: body?.max_concurrency ?? defaultConc,
            default_concurrency: defaultConc,
            quota_requests: input.quota_requests,
            quota: input.quota,
            rate_limit_5h: body?.rate_limit_5h,
            rate_limit_1d: body?.rate_limit_1d,
            rate_limit_7d: body?.rate_limit_7d,
            rpm: body?.rpm ?? body?.rate_limit_rpm,
            expires_at:
              body?.expires_at ||
              (body?.expires_in_days
                ? new Date(Date.now() + Number(body.expires_in_days) * 86400_000).toISOString()
                : null),
          })
          return json(res, 201, {
            ok: true,
            item: publicKeyView(rec, { reveal: true }),
            note: 'plaintext stays recoverable via POST /api/panel/api-keys/:id/reveal',
          })
        } catch (e) {
          const status = vmPoolHttpStatus(e.code)
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'create_failed' },
          })
        }
      }
      if (req.method === 'PATCH' && /^\/api\/panel\/api-keys\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        const body = await readBody(req, 8192).catch(() => ({}))
        const ident = panelIdentity(req)
        if (body?.vm_pool_id != null && body.vm_pool_id !== apiKeyStore.getById(id)?.vm_pool_id) {
          return json(res, 403, {
            ok: false,
            error: { code: 'key_pool_forbidden', message: '命名账号池已停用' },
          })
        }
        if (ident.role !== 'admin' && isApiCategory(body?.category)) {
          return json(res, 403, {
            ok: false,
            error: { code: 'key_category_forbidden', message: '只有管理员可以创建 API 直连密钥' },
          })
        }
        try {
          const input = normalizePanelApiKeyInput(body || {}, req)
          const currentRec = apiKeyStore.getById(id)
          const scopeInput = { group_type: body?.group_type, allowed_vms: body?.allowed_vms }
          if (ident.role === 'admin' && Object.prototype.hasOwnProperty.call(body || {}, 'vm_pool_id')) {
            scopeInput.vm_pool_id = body.vm_pool_id
          }
          const scope = normalizeKeyScope(scopeInput, { partial: true, current: currentRec })
          if (scope) {
            if (ident.role !== 'admin' && currentRec?.vm_pool_id) {
              scope.vm_pool_id = currentRec.vm_pool_id
            }
            const pools = vmPoolsFor(apiKeyStore.db)
            if (scope.vm_pool_id) assertVmPoolExists(pools, scope.vm_pool_id)
            else assertVmScope(keyScopeVms(req), scope)
            input.group_type = scope.group_type
            input.allowed_vms = scope.allowed_vms
            input.vm_pool_id = scope.vm_pool_id
          }
          const rec = apiKeyStore.update(id, input)
          if (!rec) {
            return json(res, 404, { ok: false, error: { message: 'api key not found' } })
          }
          return json(res, 200, { ok: true, item: publicKeyView(rec, { reveal: false }) })
        } catch (e) {
          return json(res, vmPoolHttpStatus(e.code), {
            ok: false,
            error: { message: String(e.message || e), code: e.code },
          })
        }
      }
      if (req.method === 'POST' && /^\/api\/panel\/api-keys\/[^/]+\/reveal$/.test(p)) {
        const id = p.split('/')[4]
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        const out = apiKeyStore.reveal(id)
        if (!out) return json(res, 404, { ok: false, error: { message: 'api key not found' } })
        if (!out.ok) {
          return json(res, 409, {
            ok: false,
            error: { message: '该密钥只留了哈希，无法还原明文；请换新', code: out.code },
          })
        }
        return json(res, 200, { ok: true, id: out.id, name: out.name, key: out.key })
      }
      if (req.method === 'POST' && /^\/api\/panel\/api-keys\/[^/]+\/rotate$/.test(p)) {
        const id = p.split('/')[4]
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        try {
          const rec = apiKeyStore.rotate(id)
          if (!rec) return json(res, 404, { ok: false, error: { message: 'api key not found' } })
          return json(res, 200, { ok: true, item: publicKeyView(rec, { reveal: true }) })
        } catch (e) {
          return json(res, 400, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'rotate_failed' },
          })
        }
      }
      if (req.method === 'POST' && /^\/api\/panel\/api-keys\/[^/]+\/reset-quota$/.test(p)) {
        const id = p.split('/')[4]
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        const rec = apiKeyStore.update(id, { reset_quota: true })
        if (!rec) return json(res, 404, { ok: false, error: { message: 'api key not found' } })
        return json(res, 200, { ok: true, item: publicKeyView(rec, { reveal: false }) })
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/api-keys\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        const ok = apiKeyStore.remove(id)
        if (!ok) return json(res, 404, { ok: false, error: { message: 'api key not found' } })
        return json(res, 200, { ok: true, deleted: id })
      }

      // ---- Request logs (normal summary + debug full; DB-backed filters/pagination) ----
      if (req.method === 'GET' && p === '/api/panel/request-logs') {
        const u = new URL(req.url, 'http://x')
        const mode = (u.searchParams.get('mode') || 'normal').toLowerCase()
        const limit = Number(u.searchParams.get('limit') || 50)
        if (mode === 'debug') {
          return json(res, 200, {
            ok: true,
            mode: 'debug',
            config: requestLog.snapshot(),
            items: requestLog.listDebug({
              limit,
              error_class: u.searchParams.get('error_class') || null,
              exclude_error_class: u.searchParams.get('exclude_error_class') || null,
              include_muted: u.searchParams.get('include_muted') === '1',
              owner_user_id:
                panelIdentity(req).role === 'user' ? req.panelUserId : u.searchParams.get('user_id') || null,
            }),
          })
        }
        const filters = {
          limit,
          offset: Number(u.searchParams.get('offset') || 0),
          api_key_id: u.searchParams.get('api_key_id') || null,
          vm_id: u.searchParams.get('vm_id') || null,
          account_id: u.searchParams.get('account_id') || null,
          model: u.searchParams.get('model') || null,
          protocol: u.searchParams.get('protocol') || null,
          status: u.searchParams.get('status') || null,
          error_class: u.searchParams.get('error_class') || null,
          exclude_error_class: u.searchParams.get('exclude_error_class') || null,
          include_muted: u.searchParams.get('include_muted') === '1',
          since: u.searchParams.get('since') || null,
          until: u.searchParams.get('until') || null,
          q: u.searchParams.get('q') || null,
          owner_user_id: panelIdentity(req).role === 'user' ? req.panelUserId : u.searchParams.get('user_id') || null,
        }
        const { items, total } = requestLog.queryNormal(filters)
        return json(res, 200, {
          ok: true,
          mode: 'normal',
          config: requestLog.snapshot(),
          items,
          total,
          limit: filters.limit,
          offset: filters.offset,
        })
      }
      if (req.method === 'GET' && p === '/api/panel/request-logs/export') {
        const u = new URL(req.url, 'http://x')
        const format = (u.searchParams.get('format') || 'jsonl').toLowerCase() === 'csv' ? 'csv' : 'jsonl'
        // Same filter parsing as the scrolling list, so "export current view" matches the page.
        // Older `/request-logs` keys stay accepted as fallbacks.
        const legacy = (k) => u.searchParams.get(k) || null
        const listed = usageLogFilters(req, u)
        const legacyStatus = legacy('status')
        const filters = {
          ...listed,
          limit: legacy('limit') || 2000,
          key_id: listed.key_id || legacy('api_key_id'),
          start_time: listed.start_time || legacy('since'),
          end_time: listed.end_time || legacy('until'),
          status_code: listed.status_code || (/^\d+$/.test(legacyStatus || '') ? legacyStatus : null),
          errors_only: legacyStatus === 'error',
        }
        const { items, total, capped } = new UsageLogsView(getDb(), {
          mutedErrorClasses: requestLog?.mutedErrorClasses,
        }).exportRows(filters)
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')
        const body = format === 'csv' ? logsToCsv(items) : logsToJsonl(items)
        const filename = `codex-vmapi-logs-${stamp}.${format}`
        res.writeHead(
          200,
          corsHeadersForRequest(req, {
            'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
            'content-disposition': `attachment; filename="${filename}"`,
            'x-kin-export-count': String(items.length),
            'x-kin-export-total': String(total),
            'x-kin-export-truncated': items.length < total || capped ? '1' : '0',
            'access-control-expose-headers':
              'content-disposition, x-kin-export-count, x-kin-export-total, x-kin-export-truncated',
          }),
        )
        res.end(body)
        return
      }
      // ---- Aggregated usage stats from request_logs (charts) ----
      if (req.method === 'GET' && p === '/api/panel/request-logs/stats') {
        const u = new URL(req.url, 'http://x')
        const bucket = (u.searchParams.get('bucket') || 'day').toLowerCase() === 'hour' ? 'hour' : 'day'
        const since = u.searchParams.get('since') || new Date(Date.now() - 7 * 86400_000).toISOString()
        const until = u.searchParams.get('until') || null
        const tenant = panelIdentity(req).role === 'user'
        const owner_user_id = tenant ? req.panelUserId : u.searchParams.get('user_id') || null
        return json(res, 200, {
          ok: true,
          bucket,
          since,
          until,
          totals: tenant ? null : requestLog.totals(),
          buckets: requestLog.aggregate({ since, until, bucket, owner_user_id }),
          window: requestLog.windowStats({ since, until, owner_user_id }),
          muted_error_classes: requestLog.snapshot().muted_error_classes,
          config: tenant ? null : requestLog.snapshot(),
        })
      }
      if (req.method === 'GET' && /^\/api\/panel\/request-logs\/[^/]+\/attempts$/.test(p)) {
        const requestId = p.split('/')[4]
        const owner_user_id = panelIdentity(req).role === 'user' ? req.panelUserId : null
        if (owner_user_id && !requestLog.getDebug(requestId, { owner_user_id })) {
          return json(res, 404, { ok: false, error: { message: 'debug log not found' } })
        }
        return json(
          res,
          200,
          panel.ok({
            request_id: requestId,
            attempts:
              (typeof ctx.getAttemptsRepo === 'function' ? ctx.getAttemptsRepo() : ctx.attemptsRepo)?.list?.(
                requestId,
              ) || [],
          }),
        )
      }
      if (req.method === 'GET' && /^\/api\/panel\/request-logs\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const owner_user_id = panelIdentity(req).role === 'user' ? req.panelUserId : null
        const rec = requestLog.getDebug(id, { owner_user_id })
        if (!rec) return json(res, 404, { ok: false, error: { message: 'debug log not found' } })
        return json(res, 200, { ok: true, item: rec })
      }

      // ---- Scrolling usage logs (keyset cursor, camelCase rows) ----
      // Lives beside /request-logs (offset + snake_case, still used by error
      // collection and export); this surface never COUNTs the table.
      const usageLogsView = () => new UsageLogsView(getDb(), { mutedErrorClasses: requestLog?.mutedErrorClasses })
      const tenantId = () => (panelIdentity(req).role === 'user' ? req.panelUserId : null)
      if (req.method === 'GET' && p === '/api/panel/usage-logs') {
        const u = new URL(req.url, 'http://x')
        return json(res, 200, panel.ok(usageLogsView().listBatch(usageLogFilters(req, u))))
      }
      if (req.method === 'GET' && p === '/api/panel/usage-logs/summary') {
        const u = new URL(req.url, 'http://x')
        return json(res, 200, panel.ok(usageLogsView().summary(usageLogFilters(req, u))))
      }
      if (req.method === 'GET' && p === '/api/panel/usage-logs/filter-options') {
        return json(res, 200, panel.ok(usageLogsView().filterOptions({ owner_user_id: tenantId() })))
      }
      if (req.method === 'GET' && p === '/api/panel/usage-logs/session-suggestions') {
        const u = new URL(req.url, 'http://x')
        const q = u.searchParams.get('q') || ''
        const limit = u.searchParams.get('limit')
        return json(res, 200, panel.ok(usageLogsView().sessionSuggestions({ q, limit, owner_user_id: tenantId() })))
      }
      if (req.method === 'GET' && p === '/api/panel/usage-logs/active-sessions') {
        const u = new URL(req.url, 'http://x')
        const minutes = u.searchParams.get('minutes')
        const limit = u.searchParams.get('limit')
        return report(res, 'activeSessions', { minutes, limit, owner_user_id: tenantId() })
      }
      if (req.method === 'GET' && p === '/api/panel/usage-logs/overview') {
        const u = new URL(req.url, 'http://x')
        const tz = u.searchParams.get('tz') || 'UTC'
        return report(res, 'overview', { tz, owner_user_id: tenantId() })
      }

      // ---- Statistics page ----
      if (req.method === 'GET' && p === '/api/panel/statistics') {
        const u = new URL(req.url, 'http://x')
        const q = statsParams(req, u, 'dimension')
        if (q.error) return json(res, 400, { ok: false, error: { message: q.error } })
        const { range, dimension, tz, owner_user_id } = q
        return report(res, 'chart', { range, dimension, tz, owner_user_id })
      }
      if (req.method === 'GET' && p === '/api/panel/statistics/leaderboard') {
        const u = new URL(req.url, 'http://x')
        const q = statsParams(req, u, 'scope')
        if (q.error) return json(res, 400, { ok: false, error: { message: q.error } })
        const { range, dimension: scope, tz, owner_user_id } = q
        const limit = u.searchParams.get('limit')
        return report(res, 'leaderboard', { range, scope, limit, tz, owner_user_id })
      }

      // ---- Backups (local auto/manual, download, restore) ----
      if (req.method === 'GET' && p === '/api/panel/backups') {
        return json(res, 200, {
          ok: true,
          items: backupService.list(),
          config: backupService.getSchedule(),
          next_auto_at: backupService.nextAutoAt(),
          restoring: backupService.isRestoring,
        })
      }
      if (req.method === 'POST' && p === '/api/panel/backups') {
        try {
          const rec = await backupService.createBackup({ kind: 'manual' })
          return json(res, 201, { ok: true, item: rec })
        } catch (e) {
          const status = e.code === 'backup_in_progress' ? 409 : 500
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'backup_failed' },
          })
        }
      }
      if (req.method === 'GET' && p === '/api/panel/backups/config') {
        return json(res, 200, {
          ok: true,
          config: backupService.getSchedule(),
          next_auto_at: backupService.nextAutoAt(),
        })
      }
      if (req.method === 'PUT' && p === '/api/panel/backups/config') {
        const body = await readBody(req, 8192).catch(() => ({}))
        try {
          const config = backupService.updateSchedule(body || {})
          return json(res, 200, { ok: true, config, next_auto_at: backupService.nextAutoAt() })
        } catch (e) {
          return json(res, 400, { ok: false, error: { message: String(e.message || e), code: e.code } })
        }
      }
      if (req.method === 'GET' && /^\/api\/panel\/backups\/[^/]+\/download$/.test(p)) {
        const id = p.split('/')[4]
        const rec = backupService.get(id)
        if (!rec || !rec.file_path || !fs.existsSync(rec.file_path)) {
          return json(res, 404, { ok: false, error: { message: 'backup file not found' } })
        }
        res.writeHead(
          200,
          corsHeadersForRequest(req, {
            'content-type': 'application/gzip',
            'content-length': fs.statSync(rec.file_path).size,
            'content-disposition': `attachment; filename="${rec.file_name}"`,
            'x-kin-backup-sha256': rec.sha256 || '',
            'access-control-expose-headers': 'content-disposition, x-kin-backup-sha256',
          }),
        )
        fs.createReadStream(rec.file_path).pipe(res)
        return
      }
      if (req.method === 'POST' && /^\/api\/panel\/backups\/[^/]+\/restore$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 4096).catch(() => ({}))
        if (body?.confirm !== true) {
          return json(res, 400, {
            ok: false,
            error: { message: 'restore requires {"confirm": true}', code: 'confirm_required' },
          })
        }
        try {
          const out = await backupService.restoreBackup(id)
          return json(res, 200, { ok: true, ...out })
        } catch (e) {
          const map = {
            backup_not_found: 404,
            backup_file_missing: 404,
            restore_in_progress: 409,
            backup_corrupt: 422,
            backup_not_ok: 422,
          }
          return json(res, map[e.code] || 500, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'restore_failed' },
          })
        }
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/backups\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        if (!backupService.remove(id)) return json(res, 404, { ok: false, error: { message: 'backup not found' } })
        return json(res, 200, { ok: true, deleted: id })
      }

      // GET /api/panel/dashboard
      if (req.method === 'GET' && p === '/api/panel/dashboard') {
        return json(
          res,
          200,
          await panel.buildDashboard({
            cfg,
            accountQuota,
            stickyRouter,
            routingConfig: ctx.routingConfig,
            stats,
            requestLog,
            poolScheduler: ctx.poolScheduler,
            proxyPool,
            clusterNodes: clusterNodesOf(ctx),
          }),
        )
      }
      if (req.method === 'GET' && p === '/api/panel/vms') {
        const ident = panelIdentity(req)
        return json(
          res,
          200,
          await panel.buildVmList({
            cfg,
            accountQuota,
            routingConfig: ctx.routingConfig,
            poolScheduler: ctx.poolScheduler,
            proxyPool,
            requestLog,
            role: ident.role,
            ownerUserId: ident.role === 'user' ? req.panelUserId : null,
            clusterNodes: clusterNodesOf(ctx),
          }),
        )
      }
      // GET /api/panel/pool/stream — live seat / queue snapshots (SSE over fetch).
      if (req.method === 'GET' && p === '/api/panel/pool/stream') {
        const ident = panelIdentity(req)
        const ownerUserId = ident.role === 'user' ? req.panelUserId : null
        return servePoolSeatStream({
          req,
          res,
          getScheduler: () => ctx.poolScheduler,
          proxyPool,
          writeSSEHeaders: ctx.writeSSEHeaders,
          visibleVmIds:
            ident.role === 'user'
              ? () =>
                  new Set(
                    filterVmsForPanel(listVms(cfg.paths.project, ctx.routingConfig), {
                      role: ident.role,
                      userId: ownerUserId,
                    }).map((vm) => vm.id),
                  )
              : null,
        })
      }
      // GET /api/panel/vms/fleet-status — must be before /vms/:id
      if (req.method === 'GET' && p === '/api/panel/vms/fleet-status') {
        return json(res, 200, panel.ok({ items: fleetStatus(cfg.paths.project) }))
      }
      // GET /api/panel/vms/create-options — same ACL as POST /vms/create; tenants cannot read cluster/local
      if (req.method === 'GET' && p === '/api/panel/vms/create-options') {
        return json(
          res,
          200,
          panel.ok({
            vm: normalizeVmConfig(ctx.routingConfig?.vm),
          }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/vms/fleet-update') {
        const body = await readBody(req, 32 * 1024).catch(() => ({}))
        const report = await runFleetUpdate(cfg.paths.project, {
          action: body.action || 'roll',
          ids: Array.isArray(body.ids) ? body.ids : null,
          concurrency: body.concurrency,
          routing: ctx.routingConfig,
        })
        return json(res, 200, panel.ok(report))
      }
      if (req.method === 'POST' && p === '/api/panel/dataplane') {
        const body = await readBody(req, 8 * 1024).catch(() => ({}))
        const parsed = parseKernelDataplanePatch(body.dataplane)
        if (!parsed.ok || !parsed.value) {
          return json(res, 400, {
            ok: false,
            error: { code: 'invalid_dataplane', message: parsed.error || 'dataplane must be wrap, cc, or crag' },
          })
        }
        const targets = parseSlotPolicyTargets({
          ids: body.ids,
          all: body.all === true || !Array.isArray(body.ids),
        })
        if (!targets.ok) {
          return json(res, 400, { ok: false, error: { message: targets.error } })
        }
        const previous = structuredClone(ctx.routingConfig)
        try {
          if (targets.all) {
            persistRoutingPatch({
              inference: {
                ...(ctx.routingConfig.inference || {}),
                dataplane: parsed.value,
              },
            })
          } else {
            for (const id of targets.ids) {
              persistSlotEnginePolicy(cfg.paths.project, id, { dataplane: parsed.value })
            }
          }
        } catch (error) {
          ctx.routingConfig = previous
          return json(res, 503, {
            ok: false,
            error: { code: 'dataplane_persist_failed', message: String(error?.message || error) },
          })
        }
        const report = await syncInstalledKernels({
          project: cfg.paths.project,
          routingConfig: ctx.routingConfig,
          body: {
            ids: targets.all ? undefined : targets.ids,
            restart: body.restart !== false,
          },
        })
        return json(
          res,
          report.ok ? 200 : 503,
          panel.ok({
            dataplane: parsed.value,
            ...report,
          }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/vms/slot-policy') {
        const body = await readBody(req, 32 * 1024).catch(() => ({}))
        const parsed = parseSlotEnginePolicyPatch(body)
        if (!parsed.ok) return json(res, 400, { ok: false, error: { message: parsed.error } })
        const targets = parseSlotPolicyTargets(body)
        if (!targets.ok) return json(res, 400, { ok: false, error: { message: targets.error } })
        const ids = targets.all ? listVms(cfg.paths.project).map((vm) => vm.id) : targets.ids
        const results = []
        for (const id of ids) results.push(await applySlotPolicyWithRuntime(id, parsed.patch))
        const failed = results.filter((item) => !item.ok)
        const report = {
          updated: results.length - failed.length,
          missing: failed.filter((item) => item.code === 'vm_not_found').map((item) => item.id),
          failed: failed.map(({ id, code, error }) => ({ id, code, error })),
          items: results
            .filter((item) => item.ok)
            .map((item) => summarizeVm(item.vm, cfg.paths.project, ctx.routingConfig)),
        }
        return json(res, 200, panel.ok(report))
      }
      // POST /api/panel/vms/pool-policy — batch slot policy
      // ({ ids: [...] } or { all: true }, plus any of weight / schedule_level /
      //  max_concurrency / max_rpm / max_sessions). Same pins and inherit
      //  semantics as the single-slot PATCH, but it only writes the records:
      //  the PATCH rebuilds a full slot detail (~4s each on a busy host), so
      //  fanning that out over 100+ slots starves the control plane.
      if (req.method === 'POST' && p === '/api/panel/vms/pool-policy') {
        const body = await readBody(req, 64 * 1024).catch(() => ({}))
        const targets = parseSlotPolicyTargets(body)
        if (!targets.ok) return json(res, 400, { ok: false, error: { message: targets.error } })
        const has = (key) => Object.prototype.hasOwnProperty.call(body, key)
        const hasWeight = has('weight')
        const hasLevel = has('schedule_level')
        const hasConc = has('max_concurrency')
        const hasRpm = has('max_rpm')
        const hasSessions = has('max_sessions')
        if (!hasWeight && !hasLevel && !hasConc && !hasRpm && !hasSessions) {
          return json(res, 400, {
            ok: false,
            error: { message: 'weight, schedule_level, max_concurrency, max_rpm or max_sessions required' },
          })
        }
        // null (or '') unpins a slot: weight goes back to the default 1,
        // schedule_level to auto, and the runtime caps to their tier / global
        // default — exactly what the single-slot PATCH does.
        const readIntOrNull = (value, min, max, label) => {
          if (value === null || value === '') return { ok: true, value: null }
          if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
            return { ok: false, error: `${label} must be an integer from ${min} to ${max}, or null` }
          }
          return { ok: true, value }
        }
        let nextWeight = null
        if (hasWeight) {
          const parsed = readIntOrNull(body.weight, 1, 100, 'weight')
          if (!parsed.ok) {
            return json(res, 400, { ok: false, error: { code: 'invalid_weight', message: parsed.error } })
          }
          nextWeight = parsed.value === null ? 1 : parsed.value
        }
        let nextLevel = null
        if (hasLevel) {
          const parsed = parseScheduleLevelInput(body.schedule_level)
          if (!parsed.ok) return json(res, 400, { ok: false, error: { message: parsed.error } })
          nextLevel = parsed.value
        }
        let nextConc = null
        if (hasConc) {
          const parsed = readIntOrNull(body.max_concurrency, 0, 256, 'max_concurrency')
          if (!parsed.ok) {
            return json(res, 400, { ok: false, error: { code: 'invalid_concurrency', message: parsed.error } })
          }
          nextConc = parsed.value
        }
        let nextRpm = null
        if (hasRpm) {
          const parsed = readIntOrNull(body.max_rpm, 0, 1_000_000, 'max_rpm')
          if (!parsed.ok) {
            return json(res, 400, { ok: false, error: { code: 'invalid_rpm', message: parsed.error } })
          }
          nextRpm = parsed.value
        }
        let nextSessions = null
        if (hasSessions) {
          const parsed = readIntOrNull(body.max_sessions, 0, 256, 'max_sessions')
          if (!parsed.ok) {
            return json(res, 400, { ok: false, error: { code: 'invalid_sessions', message: parsed.error } })
          }
          nextSessions = parsed.value
        }
        const ids = targets.all ? listVms(cfg.paths.project).map((vm) => vm.id) : targets.ids
        const missing = []
        const failed = []
        const items = []
        for (const id of ids) {
          try {
            const existing = getVm(cfg.paths.project, id)
            if (existing && hasConc && nextConc === 0 && isCodexVm(existing)) {
              failed.push({ id, error: 'GPT max_concurrency must be between 1 and 256' })
              continue
            }
            let record = null
            if (hasWeight || hasLevel) {
              record = patchVmRecord(cfg.paths.project, id, (current) => {
                const policy = { ...(current.policy || {}) }
                if (hasWeight) policy.weight = nextWeight
                if (hasLevel) {
                  if (nextLevel == null) delete policy.priority
                  else policy.priority = nextLevel
                  if (!hasWeight && isCodexVm(current)) policy.weight = nextLevel ?? 1
                }
                return { policy }
              })
            } else {
              record = getVm(cfg.paths.project, id)
            }
            if (!record) {
              missing.push(id)
              continue
            }
            if (hasConc && nextConc !== null) applyVmConcurrency(id, nextConc, { override: true })
            if (hasRpm && nextRpm !== null) applyVmRpm(id, nextRpm, { override: true })
            if (hasSessions && nextSessions !== null) ctx.applyVmMaxSessions(id, nextSessions, { override: true })
            const inherit = {}
            if (hasConc && nextConc === null) inherit.concurrency = true
            if (hasRpm && nextRpm === null) inherit.rpm = true
            if (hasSessions && nextSessions === null) inherit.maxSessions = true
            if (Object.keys(inherit).length) inheritVmScheduling(id, inherit)
            const fresh = getVm(cfg.paths.project, id) || record
            const policy = fresh.policy || {}
            items.push({
              id,
              weight: Number(policy.weight ?? 1),
              schedule_level: manualScheduleLevelOf(fresh) ?? 'auto',
              max_concurrency: policy.maxConcurrency ?? null,
              concurrency_override: !!policy.concurrencyOverride,
              max_rpm: policy.maxRpm ?? null,
              max_sessions: policy.maxSessions ?? null,
            })
          } catch (error) {
            failed.push({ id, error: (error && error.message) || String(error) })
          }
        }
        return json(res, 200, panel.ok({ updated: items.length, missing, failed, items }))
      }
      // POST /api/panel/vms/:id/reload
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/reload$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const reloaded = await reloadSlotReady(vm, cfg.paths.project, { routing: ctx.routingConfig })
        if (!reloaded.ok) {
          return json(res, 500, {
            ok: false,
            error: { message: reloaded.error || 'reload failed', code: reloaded.code },
          })
        }
        return json(res, 200, panel.ok({ id, reload: reloaded }))
      }
      // POST /api/panel/vms/:id/shell-ticket — single-use ticket for the slot terminal WebSocket
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/shell-ticket$/.test(p)) {
        const body = await readBody(req, 1024).catch(() => ({}))
        const issued = await ctx.slotShell.issueTicket(p.split('/')[4], { login: body.login === true })
        if (!issued.ok) return json(res, issued.status, { ok: false, error: issued.error })
        return json(res, 200, panel.ok({ ticket: issued.ticket, expires_in: issued.expires_in }))
      }
      // POST /api/panel/vms/:id/collect-identity
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/collect-identity$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const collected = await collectSlotIdentity(cfg.paths.project, vm)
        if (!collected.ok) {
          return json(res, 502, {
            ok: false,
            error: { message: collected.error || 'collect failed', code: collected.code },
          })
        }
        return json(res, 200, panel.ok(collected))
      }
      if (req.method === 'PATCH' && /^\/api\/panel\/vms\/[^/]+\/owner$/.test(p)) {
        if (panelIdentity(req).role !== 'admin') {
          return json(res, 403, { ok: false, error: { code: 'forbidden', message: '当前权限无法执行此操作' } })
        }
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const body = await readBody(req, 8192).catch(() => ({}))
        const nextOwner =
          body.user_id === null || body.user_id === '' ? null : normalizeOwnerId(body.user_id || body.owner_user_id)
        if (nextOwner && !panelUsers.getById(nextOwner)) {
          return json(res, 404, { ok: false, error: { message: 'user not found' } })
        }
        const currentOrigin = vm.origin || VM_ORIGIN.platform
        if (!nextOwner && currentOrigin === VM_ORIGIN.userCreated) {
          return json(res, 400, {
            ok: false,
            error: { code: 'cannot_unassign_user_created', message: '自建 VM 不能收回进平台池，请删除' },
          })
        }
        const origin = assignOriginForOwner(nextOwner, { previousOrigin: currentOrigin, actorRole: 'admin' })
        const saved = persistVmOwner(cfg.paths.project, id, { ownerUserId: nextOwner, origin })
        return json(res, 200, panel.ok({ vm: summarizeVm(saved, cfg.paths.project, ctx.routingConfig) }))
      }

      if (['GET', 'POST'].includes(req.method) && p === '/api/panel/account-alerts') {
        if (panelIdentity(req).role !== 'admin')
          return json(res, 403, { ok: false, error: { message: '仅管理员可查看提醒' } })
        if (req.method === 'GET')
          return json(
            res,
            200,
            panel.ok({ items: readAccountAlerts(cfg.paths.project).filter((item) => !item.acknowledged_at) }),
          )
        const body = await readBody(req, 8192)
        if (!acknowledgeAccountAlert(cfg.paths.project, body?.id))
          return json(res, 404, { ok: false, error: { message: '提醒不存在' } })
        return json(res, 200, panel.ok({ acknowledged: true }))
      }
      // Human quality decisions are admin-only; list metadata contains no generated code.
      if (/^\/api\/panel\/vms\/[^/]+\/hardware$/.test(p)) {
        if (panelIdentity(req).role !== 'admin')
          return json(res, 403, { ok: false, error: { message: '仅管理员可修改硬件配置' } })
        const id = p.split('/')[4],
          vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { message: '账号不存在' } })
        try {
          if (req.method === 'GET') return json(res, 200, panel.ok(readDockerHardware(cfg.paths.project, vm)))
          if (req.method === 'POST') {
            const body = await readBody(req, 16384)
            const result = await applyDockerHardware(cfg.paths.project, vm, body)
            return json(res, 200, panel.ok(result))
          }
          return json(res, 405, { ok: false, error: { message: '不支持的请求方法' } })
        } catch (error) {
          console.warn('[hardware] update failed', { vm_id: id, code: error.code || error.name })
          return json(res, error.status || 502, {
            ok: false,
            error: { message: error.status ? error.message : 'Docker 硬件配置更新失败，原配置已尝试回滚' },
          })
        }
      }
      if (p === '/api/panel/account-test-batch' || p === '/api/panel/account-test-batch/cancel') {
        if (panelIdentity(req).role !== 'admin')
          return json(res, 403, { ok: false, error: { message: '仅管理员可运行批量测试' } })
        try {
          const batch = accountBatch()
          if (req.method === 'GET' && p === '/api/panel/account-test-batch')
            return json(
              res,
              200,
              panel.ok({ job: batch.snapshot({ results: url.searchParams.get('results') === '1' }) }),
            )
          if (req.method === 'POST') {
            if (p.endsWith('/cancel')) return json(res, 200, panel.ok({ job: batch.cancel() }))
            const body = await readBody(req, 64 * 1024)
            return json(res, 200, panel.ok({ job: batch.start(body) }))
          }
          return json(res, 405, { ok: false, error: { message: '不支持的请求方法' } })
        } catch (error) {
          return json(res, error.status || 500, {
            ok: false,
            error: { message: error.status ? error.message : '批量测试任务处理失败' },
          })
        }
      }
      if (req.method === 'GET' && p === '/api/panel/account-reviews') {
        if (panelIdentity(req).role !== 'admin')
          return json(res, 403, { ok: false, error: { message: '仅管理员可评审' } })
        const batch = accountBatch().snapshot()
        const hidden = new Set(
          batch && ['running', 'cancelling'].includes(batch.status)
            ? batch.items.filter((item) => item.vm).map((item) => item.vm.id)
            : [],
        )
        const items = listVms(cfg.paths.project).flatMap((vm) => {
          if (hidden.has(vm.id)) return []
          const health = accountHealthOf(getVm(cfg.paths.project, vm.id))
          return health?.status === 'review_required' && health.review_id
            ? [{ vm_id: vm.id, name: vm.name || vm.id, review_id: health.review_id, last_test_at: health.last_test_at }]
            : []
        })
        return json(res, 200, panel.ok({ items }))
      }
      if (['GET', 'POST'].includes(req.method) && /^\/api\/panel\/vms\/[^/]+\/account-review$/.test(p)) {
        if (panelIdentity(req).role !== 'admin')
          return json(res, 403, { ok: false, error: { message: '仅管理员可评审' } })
        const id = p.split('/')[4]
        if (!isValidVmId(id)) return json(res, 400, { ok: false, error: { message: '账号 ID 无效' } })
        try {
          if (req.method === 'GET') return json(res, 200, panel.ok(readAccountReview(cfg.paths.project, id)))
          const body = await readBody(req, 8192)
          const state = submitAccountReview(cfg.paths.project, id, body, {
            config: ctx.routingConfig.codex?.account_testing,
            reviewer: panelIdentity(req).user || 'admin',
          })
          return json(res, 200, panel.ok({ account_health: state }))
        } catch (error) {
          if (![400, 404, 409].includes(error.status)) throw error
          return json(res, error.status, { ok: false, error: { message: error.message } })
        }
      }

      // GET /api/panel/vms/:id
      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const ident = panelIdentity(req)
        const result = await panel.buildVmDetail({
          cfg,
          accountQuota,
          id,
          routingConfig: ctx.routingConfig,
          poolScheduler: ctx.poolScheduler,
          requestLog,
          proxyPool,
          kernelHealth: panelKernelHealth,
          clusterNodes: clusterNodesOf(ctx),
          role: ident.role,
        })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }
      // PATCH /api/panel/vms/:id — hot concurrency / allowed models (no VM restart)
      if (req.method === 'PATCH' && /^\/api\/panel\/vms\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const body = await readBody(req, 8192).catch(() => ({}))
        const currentVm = getVm(cfg.paths.project, id)
        if (!currentVm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const strictInteger = (value, min, max, label, { nullable = false } = {}) => {
          if (nullable && value === null) return null
          if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
            throw new TypeError(`${label} must be an integer`)
          }
          if (value < min || value > max) throw new RangeError(`${label} must be between ${min} and ${max}`)
          return value
        }
        const hasConcurrency =
          Object.prototype.hasOwnProperty.call(body || {}, 'max_concurrency') ||
          Object.prototype.hasOwnProperty.call(body || {}, 'maxConcurrency')
        const hasRpm =
          Object.prototype.hasOwnProperty.call(body || {}, 'max_rpm') ||
          Object.prototype.hasOwnProperty.call(body || {}, 'maxRpm')
        const next = Object.prototype.hasOwnProperty.call(body || {}, 'max_concurrency')
          ? body.max_concurrency
          : body.maxConcurrency
        const nextRpm = Object.prototype.hasOwnProperty.call(body || {}, 'max_rpm') ? body.max_rpm : body.maxRpm
        const hasMaxSessions = body && Object.prototype.hasOwnProperty.call(body, 'max_sessions')
        // Explicit null = drop the slot's pin and follow its tier / global default again.
        const inheritConc = body?.max_concurrency === null
        const inheritRpm = body?.max_rpm === null
        const hasSessionSlots = body && Object.prototype.hasOwnProperty.call(body, 'session_slots')
        const hasQuotaOverride = body && Object.prototype.hasOwnProperty.call(body, 'quota_override')
        const hasModels = body && Object.prototype.hasOwnProperty.call(body, 'allowed_models')
        const hasAuthScheme = body && (body.auth_scheme != null || body.authScheme != null)
        const hasScheduleLevel = body && Object.prototype.hasOwnProperty.call(body, 'schedule_level')
        const hasAccountTesting = body && Object.prototype.hasOwnProperty.call(body, 'account_testing_enabled')
        const hasRuntimeType = body && Object.prototype.hasOwnProperty.call(body, 'runtime_type')
        const hasActiveHours = body && Object.prototype.hasOwnProperty.call(body, 'active_hours')
        const hasTimezone = body && Object.prototype.hasOwnProperty.call(body, 'timezone')
        const hasWeight = body && Object.prototype.hasOwnProperty.call(body, 'weight')
        const hasMemory =
          body &&
          (Object.prototype.hasOwnProperty.call(body, 'memory') ||
            (body.machine &&
              typeof body.machine === 'object' &&
              !Array.isArray(body.machine) &&
              Object.prototype.hasOwnProperty.call(body.machine, 'memory')))
        // `timezone_follow_proxy: true` re-attaches the slot to its exit node's
        // zone, undoing an earlier hand-pinned value.
        const followProxyTz = body?.timezone_follow_proxy === true || body?.timezoneFollowProxy === true
        const hasSlotPolicy =
          body &&
          (Object.prototype.hasOwnProperty.call(body, 'inference_engine') ||
            Object.prototype.hasOwnProperty.call(body, 'persona_preset'))
        if (
          !hasConcurrency &&
          !hasRpm &&
          !inheritConc &&
          !inheritRpm &&
          !hasSessionSlots &&
          !hasMaxSessions &&
          !hasQuotaOverride &&
          !hasModels &&
          !hasAuthScheme &&
          !hasSlotPolicy &&
          !hasScheduleLevel &&
          !hasAccountTesting &&
          !hasRuntimeType &&
          !hasActiveHours &&
          !hasTimezone &&
          !hasWeight &&
          !hasMemory &&
          !followProxyTz
        ) {
          return json(res, 400, {
            ok: false,
            error: {
              message:
                'max_concurrency, max_rpm, max_sessions, session_slots, quota_override, allowed_models, auth_scheme, inference_engine, persona_preset, schedule_level, active_hours, timezone, weight, machine.memory or timezone_follow_proxy required',
            },
          })
        }
        try {
          if (hasAccountTesting && typeof body.account_testing_enabled !== 'boolean')
            throw new TypeError('account_testing_enabled must be boolean')
          if (hasRuntimeType && body.runtime_type !== 'docker')
            throw new TypeError('仅支持 Docker 账号，虚拟机功能已移除')
          if (hasConcurrency && next !== null) strictInteger(next, isCodexVm(currentVm) ? 1 : 0, 256, 'max_concurrency')
          if (hasRpm && nextRpm !== null) strictInteger(nextRpm, 0, 1_000_000, 'max_rpm')
          if (hasSessionSlots && body.session_slots !== null)
            strictInteger(body.session_slots, SESSION_SLOT_MIN, SESSION_SLOT_MAX, 'session_slots')
          if (hasMaxSessions && body.max_sessions !== null) strictInteger(body.max_sessions, 0, 256, 'max_sessions')
          // null puts the slot back on the default weight of 1
          if (hasWeight && body.weight !== null) strictInteger(body.weight, 1, 100, 'weight')
        } catch (error) {
          return json(res, 400, {
            ok: false,
            error: { code: 'invalid_scheduling_value', message: error.message },
          })
        }
        const parsedScheduleLevel = hasScheduleLevel ? parseScheduleLevelInput(body.schedule_level) : null
        if (parsedScheduleLevel && !parsedScheduleLevel.ok) {
          return json(res, 400, { ok: false, error: { message: parsedScheduleLevel.error } })
        }
        const parsedActiveHours = hasActiveHours ? parseActiveHoursInput(body.active_hours) : null
        if (parsedActiveHours && !parsedActiveHours.ok) {
          return json(res, 400, { ok: false, error: { message: parsedActiveHours.error } })
        }
        const parsedQuotaOverride = hasQuotaOverride ? parseVmQuotaOverride(body.quota_override) : null
        if (parsedQuotaOverride && !parsedQuotaOverride.ok) {
          return json(res, 400, { ok: false, error: { message: parsedQuotaOverride.error } })
        }
        if (parsedQuotaOverride) {
          if (isCodexVm(currentVm)) {
            return json(res, 400, {
              ok: false,
              error: { code: 'gpt_quota_override_forbidden', message: 'GPT slots do not use Claude quota tiers' },
            })
          }
        }
        if (hasSessionSlots && isCodexVm(currentVm)) {
          return json(res, 400, {
            ok: false,
            error: { code: 'gpt_session_slots_forbidden', message: 'GPT slots do not use native session slots' },
          })
        }
        if (hasMaxSessions && !isCodexVm(currentVm)) {
          return json(res, 400, {
            ok: false,
            error: { code: 'claude_max_sessions_forbidden', message: 'Claude 槽不使用 OpenAI 会话容量上限' },
          })
        }
        if (hasAuthScheme && hostUnsupported(res, currentVm, 'auth_scheme')) return
        if (
          hasSlotPolicy &&
          Object.prototype.hasOwnProperty.call(body, 'inference_engine') &&
          (isCodexVm(currentVm) || hostUnsupported(res, currentVm, 'engine_switch'))
        ) {
          if (isCodexVm(currentVm)) {
            return json(res, 400, {
              ok: false,
              error: { code: 'gpt_engine_forbidden', message: 'GPT slots do not use go or rust inference engines' },
            })
          }
          return
        }
        if (hasModels) {
          const parsed = parseAllowedModelsPatch(body.allowed_models, { vm: currentVm })
          if (!parsed.ok) return json(res, 400, { ok: false, error: { message: parsed.error } })
        }
        if (hasSlotPolicy) {
          const parsed = parseSlotEnginePolicyPatch(body)
          if (!parsed.ok) return json(res, 400, { ok: false, error: { message: parsed.error } })
        }
        let timezoneSync = null
        if (hasTimezone && currentVm.browser_environment?.schema === 1)
          return json(res, 400, {
            ok: false,
            error: { code: 'proxy_environment_managed', message: '环境时区、区域和语言强制跟随代理' },
          })
        if (hasTimezone) {
          // Any IANA zone is allowed — the US presets are UI defaults, not a
          // whitelist. Reject only what Intl (and therefore the container TZ)
          // cannot resolve, so a typo never reaches `docker run -e TZ=`.
          const zone = validTimezone(body.timezone)
          if (!zone) {
            return json(res, 400, {
              ok: false,
              error: {
                type: 'invalid_request_error',
                code: 'invalid_timezone',
                message: '时区必须是有效的 IANA 名称，如 Asia/Tokyo',
                param: 'timezone',
              },
            })
          }
          timezoneSync = { timezone: zone, source: 'manual' }
        } else if (followProxyTz) {
          const synced = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, id, {
            force: true,
            persist: false,
          })
          if (!synced.ok) {
            return json(res, 400, {
              ok: false,
              error: {
                type: 'invalid_request_error',
                code: synced.reason || 'proxy_timezone_unknown',
                message: '未能从代理节点取到时区，请先检测代理地理位置',
              },
            })
          }
          timezoneSync = { applied: false, timezone: synced.timezone, source: 'proxy_geo' }
        }
        if (
          timezoneSync &&
          usesOfficialNativeCodex(currentVm) &&
          currentVm.status === 'running' &&
          timezoneSync.timezone !== currentVm.timezone
        )
          return json(res, 409, {
            ok: false,
            error: {
              code: 'timezone_requires_stopped_account',
              message: '请先停止账号，再应用系统时区',
            },
          })
        if (hasConcurrency && next !== null) {
          const vm = applyVmConcurrency(id, next, { override: true })
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        if (hasRpm && nextRpm !== null) {
          const vm = applyVmRpm(id, nextRpm, { override: true })
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        if ((hasConcurrency && next === null) || (hasRpm && nextRpm === null)) {
          const vm = inheritVmScheduling(id, {
            concurrency: hasConcurrency && next === null,
            rpm: hasRpm && nextRpm === null,
          })
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        if (hasSessionSlots) {
          if (body.session_slots === null) {
            inheritVmScheduling(id, { sessionSlots: true })
          } else {
            const vm = applyVmSessionSlots(id, normalizeSessionSlots(body.session_slots), { override: true })
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
        }
        if (hasMaxSessions) {
          if (body.max_sessions === null) {
            const vm = inheritVmScheduling(id, { maxSessions: true })
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          } else {
            const vm = ctx.applyVmMaxSessions(id, body.max_sessions, { override: true })
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
        }
        if (parsedQuotaOverride) {
          const vm = applyVmQuotaOverride(id, parsedQuotaOverride.value)
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        if (hasModels) {
          const parsed = parseAllowedModelsPatch(body.allowed_models, { vm: currentVm })
          const vm = persistAllowedModels(cfg.paths.project, id, parsed.value)
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        if (hasAuthScheme) {
          const vm = persistSlotAuthScheme(cfg.paths.project, id, body.auth_scheme || body.authScheme)
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        let slotPolicyResult = null
        if (hasSlotPolicy) {
          const parsed = parseSlotEnginePolicyPatch(body)
          slotPolicyResult = await applySlotPolicyWithRuntime(id, parsed.patch)
          if (!slotPolicyResult.ok) {
            const status =
              slotPolicyResult.code === 'vm_not_found'
                ? 404
                : slotPolicyResult.code === 'gpt_engine_forbidden'
                  ? 400
                  : 503
            return json(res, status, {
              ok: false,
              error: {
                code: slotPolicyResult.code,
                message: slotPolicyResult.error || 'inference engine switch failed',
              },
            })
          }
        }
        if (parsedScheduleLevel) {
          const vm = persistVmScheduleLevel(cfg.paths.project, id, parsedScheduleLevel.value)
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        if (hasAccountTesting)
          patchVmRecord(cfg.paths.project, id, { account_testing_enabled: body.account_testing_enabled })
        if (hasRuntimeType && body.runtime_type !== (currentVm.runtime?.type || currentVm.runtime_type || 'docker')) {
          patchVmRecord(cfg.paths.project, id, (record) => ({
            runtime: { ...(record.runtime || {}), type: body.runtime_type },
            runtime_type: body.runtime_type,
            runtime_migration_required: true,
          }))
        }
        if (parsedActiveHours) {
          const vm = persistVmActiveHours(cfg.paths.project, id, parsedActiveHours.value)
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        if (hasTimezone) {
          const vm = persistVmTimezone(cfg.paths.project, id, timezoneSync.timezone, { source: 'manual' })
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          const kernel = projectSlotKernelConfig(vm)
          timezoneSync.applied = true
          timezoneSync.kernel_hot = kernel?.changed === true
        } else if (followProxyTz) {
          const synced = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, id, { force: true })
          timezoneSync = { applied: synced.applied, timezone: synced.timezone, source: 'proxy_geo' }
          if (synced.applied) {
            const kernel = projectSlotKernelConfig({ id })
            timezoneSync.kernel_hot = kernel?.changed === true
          }
        }
        if (hasWeight) {
          const nextWeight = body.weight === null ? 1 : body.weight
          const vm = patchVmRecord(cfg.paths.project, id, (record) => ({
            policy: { ...(record.policy || {}), weight: nextWeight },
          }))
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        let memoryRaiseResult = null
        if (hasMemory) {
          const requestedMemory =
            body.machine && typeof body.machine === 'object' && !Array.isArray(body.machine)
              ? body.machine.memory
              : body.memory
          const liveVm = getVm(cfg.paths.project, id) || currentVm
          const raiseMemory = ctx.raiseDockerSlotMemory || raiseDockerSlotMemory
          const raised = raiseMemory(cfg.paths.project, liveVm, requestedMemory, {
            routing: ctx.routingConfig,
          })
          if (!raised.ok) {
            if (raised.code === 'memory_limit_disabled')
              return json(res, 409, { ok: false, error: { code: raised.code, message: raised.message } })
            const status =
              raised.code === 'vm_not_found'
                ? 404
                : raised.code === 'invalid_memory' ||
                    raised.code === 'memory_not_increased' ||
                    raised.code === 'kvm_memory_raise_forbidden'
                  ? 400
                  : 502
            return json(res, status, {
              ok: false,
              error: {
                code: raised.code,
                message: raised.message,
                requested: raised.requested ?? requestedMemory ?? null,
                container_memory: raised.container_memory ?? null,
                current: raised.current ?? null,
              },
            })
          }
          memoryRaiseResult = {
            previous: raised.previous,
            memory: raised.memory,
            container_memory: raised.container_memory,
          }
        }
        const detail = await panel.buildVmDetail({
          cfg,
          accountQuota,
          id,
          routingConfig: ctx.routingConfig,
          poolScheduler: ctx.poolScheduler,
          requestLog,
          proxyPool,
          kernelHealth: panelKernelHealth,
          clusterNodes: clusterNodesOf(ctx),
          role: panelIdentity(req).role,
        })
        if (slotPolicyResult && detail?.data) {
          detail.data.engine_switch = {
            configured_engine: slotPolicyResult.configured_engine,
            resolved_engine: slotPolicyResult.resolved_engine,
            active_engine: slotPolicyResult.active_engine,
            runtime: slotPolicyResult.runtime,
          }
        }
        if (timezoneSync && detail?.data) detail.data.timezone_sync = timezoneSync
        if (memoryRaiseResult && detail?.data) detail.data.memory_raise = memoryRaiseResult
        return json(res, 200, detail)
      }
      // POST /api/panel/vms/:id/probe
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/probe$/.test(p)) {
        const id = p.split('/')[4]
        const result = await panel.buildProbeOne({
          cfg,
          accountQuota,
          id,
          hop: true,
          force: true,
          routingConfig: ctx.routingConfig,
        })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }
      // POST /api/panel/vms/:id/exit-probe — geo probe through the slot's real exit.
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/exit-probe$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const result = await probeVmExitGeo(vm)
        if (!result.ok)
          return json(res, 502, {
            ok: false,
            error: { code: result.code || 'exit_probe_failed', message: result.error },
          })
        return json(res, 200, panel.ok({ vm_id: id, ...result }))
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/openai-quota\/refresh$/.test(p)) {
        const id = p.split('/')[4]
        const result = await panel.buildOpenaiQuotaRefresh({ cfg, id, routingConfig: ctx.routingConfig })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/openai-quota\/reset$/.test(p)) {
        const id = p.split('/')[4]
        const result = await panel.buildOpenaiQuotaReset({
          cfg,
          id,
          routingConfig: ctx.routingConfig,
          idempotencyKey: req.headers['idempotency-key'],
        })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }

      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/test-schedule$/.test(p)) {
        return await handleVmTestSchedule(req, res, p.split('/')[4])
      }
      if (req.method === 'PUT' && /^\/api\/panel\/vms\/[^/]+\/test-schedule$/.test(p)) {
        return await handleVmTestSchedule(req, res, p.split('/')[4])
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/vms\/[^/]+\/test-schedule$/.test(p)) {
        return await handleVmTestSchedule(req, res, p.split('/')[4])
      }

      if (req.method === 'GET' && p === '/api/panel/test-schedule/default') {
        return await handleVmTestScheduleDefault(req, res)
      }
      if (req.method === 'PUT' && p === '/api/panel/test-schedule/default') {
        return await handleVmTestScheduleDefault(req, res)
      }
      if (req.method === 'POST' && p === '/api/panel/test-schedule/sync') {
        return await handleVmTestScheduleSync(req, res)
      }

      // POST /api/panel/vms/:id/test-chat — sub2api-style model connectivity test
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/test-chat$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 64 * 1024).catch(() => ({}))
        const controller = new AbortController()
        const onClosed = () => {
          if (!res.writableEnded) controller.abort()
        }
        res.once('close', onClosed)
        try {
          const result = await runVmTestChat({
            projectRoot: cfg.paths.project,
            vmId: id,
            model: body.model || body.model_id || '',
            prompt: body.prompt || body.message || '',
            max_tokens: body.max_tokens,
            reasoning_effort: body.reasoning_effort || body.effort,
            timeoutMs: body.timeout_ms || body.timeoutMs,
            manualPelican: panelIdentity(req).role === 'admin' && body.manual_pelican === true,
            failure_policy: body.failure_policy,
            extraHeaders: body.failure_policy === 'keep' ? { 'x-kin-test-keep': '1' } : {},
            baseUrl: `http://127.0.0.1:${cfg.port}`,
            apiKey: cfg.api_key,
            accountQuota,
            signal: controller.signal,
          })
          return json(res, 200, panel.ok(result))
        } finally {
          res.off('close', onClosed)
        }
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/count-tokens$/.test(p)) {
        return json(res, 404, { ok: false, error: { code: 'not_found', message: 'not found' } })
      }
      // GET /api/panel/test-models — models available for test dropdown
      if (req.method === 'GET' && p === '/api/panel/test-models') {
        const vmId = url.searchParams.get('vm_id') || url.searchParams.get('vm') || ''
        if (vmId && (userMissesVmId(req, cfg.paths.project, vmId) || !isCodexVm(getVm(cfg.paths.project, vmId) || {}))) {
          return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        // A live refresh rewrites the shared Codex catalog; only admins may trigger it.
        const refresh =
          panelIdentity(req).role === 'admin' &&
          (url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true')
        const payload = await resolveTestModels({
          projectRoot: cfg.paths.project,
          vmId,
          platform: 'openai',
          refresh,
        })
        return json(
          res,
          200,
          panel.ok({ ...payload, account_testing: normalizeAccountTesting(ctx.routingConfig.codex?.account_testing) }),
        )
      }

      if (req.method === 'POST' && p === '/api/panel/vms/schedule/hold') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const reason = String(body?.reason || KERNEL_UPDATE_HOLD).slice(0, 64)
        const ids = holdSchedulableSlots(cfg.paths.project, reason)
        const drain = await waitForSlotDrain(ctx.poolScheduler, ids)
        if (!drain.ok) {
          const restored = resumeSchedulableSlots(cfg.paths.project, ids, reason)
          return json(res, 409, {
            ok: false,
            error: { code: 'slots_busy', message: '在途请求未结束，已恢复调度' },
            data: { paused: ids.length, restored: restored.length, inflight: drain.inflight, drained: false },
          })
        }
        return json(res, 200, panel.ok({ paused: ids.length, inflight: 0, drained: true }))
      }
      if (req.method === 'POST' && p === '/api/panel/vms/schedule/resume') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const reason = String(body?.reason || KERNEL_UPDATE_HOLD).slice(0, 64)
        const ids = (listVms(cfg.paths.project) || [])
          .filter((vm) => vm?.schedule_disabled_reason === reason)
          .map((vm) => vm.id)
        const restored = resumeSchedulableSlots(cfg.paths.project, ids, reason)
        return json(res, 200, panel.ok({ restored: restored.length }))
      }

      // POST /api/panel/vms/:id/schedulable — sub2api-style schedule toggle
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/schedulable$/.test(p)) {
        const id = p.split('/')[4]
        if (!getVm(cfg.paths.project, id)) {
          const e = makeError({
            type: ErrorType.NOT_FOUND,
            code: ErrorCode.VM_NOT_FOUND,
            message: 'vm not found',
            status: 404,
          })
          return json(res, e.status, { ok: false, error: e.body.error })
        }
        const body = await readBody(req, 8192).catch(() => ({}))
        if (typeof body?.schedulable !== 'boolean') {
          return json(res, 400, { ok: false, error: { message: 'schedulable required' } })
        }
        const currentVm = getVm(cfg.paths.project, id)
        const credentialFailure =
          /oauth_revoked|oauth_invalid_grant|invalid_grant|refresh_token_missing|token has been revoked/i.test(
            `${currentVm?.claude?.refresh_error || ''} ${currentVm?.schedule_disabled_reason || ''}`,
          )
        if (body.schedulable && credentialFailure) {
          return json(res, 409, {
            ok: false,
            error: { code: 'credential_unavailable', message: '凭证已失效或吊销，请重新导入凭证后再开启调度' },
          })
        }
        const reason = body.schedulable ? null : body.reason || 'disabled'
        const summary = setVmSchedulable(cfg.paths.project, id, body.schedulable, reason, {
          preserveStatus: true,
          source: 'manual',
        })
        if (summary?.schedulable) wakeOpenAIWaiter(id)
        return json(
          res,
          200,
          panel.ok({
            id,
            schedulable: summary?.schedulable !== false,
            schedule_manual: summary?.schedule_manual === true,
            schedule_disabled_reason: summary?.schedule_disabled_reason || null,
            status: summary?.status || null,
          }),
        )
      }
      // Manual recovery removes local scheduling holds, not upstream limits or lost credentials.
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/cooldown\/clear$/.test(p)) {
        const id = p.split('/')[4]
        if (!isValidVmId(id)) return json(res, 400, { ok: false, error: { message: '账号 ID 无效' } })
        const vm = getVm(cfg.paths.project, id)
        const codex = vm && isCodexVm(vm)
        const lostLogin = vm && (accountHealthOf(vm)?.status === 'login_required' ||
          /oauth_revoked|invalid_grant|refresh_token_missing|token has been revoked/i.test(
            String(vm.schedule_disabled_reason || '') + ' ' + String(vm.claude?.refresh_error || '')))
        if (vm && !lostLogin) {
          const now = Date.now()
          const limited = /429|rate_limit/.test(vm.manual_cooldown?.reason || '') && vm.manual_cooldown.until > now
          patchVmRecord(cfg.paths.project, id, {
            manual_cooldown: limited ? vm.manual_cooldown : null,
            resident_protection: releaseLoginProtection(clearResidentProtection(vm.resident_protection, now)),
            account_health: null,
            ...(codex ? {
              maintenance: false, schedulable: true, schedule_disabled_reason: null,
              schedule_updated_at: new Date(now).toISOString(),
              ...(vm.status === 'paused' ? { status: 'running' } : {}),
            } : {}),
          })
          clearEmergencyAccountGuard(id)
          if (openAIAccountHold(id, now)?.reason !== 'rate_limited') clearOpenAIAccountHold(id)
        }
        const result = panel.clearVmCooldown({
          cfg,
          accountQuota,
          stickyRouter: codex ? null : stickyRouter,
          poolScheduler: ctx.poolScheduler,
          id,
        })
        if (result.status) return json(res, result.status, result.body)
        if (codex) {
          const current = getVm(cfg.paths.project, id)
          syncCodexQuotaSchedule(cfg.paths.project, current, { policy: ctx.routingConfig?.codex?.quota })
          const summary = summarizeVm(current, cfg.paths.project, ctx.routingConfig)
          const blocked = lostLogin ? '账号已掉登录，请先重新登录' :
            summary.quota_policy?.reason ? '本地状态已恢复，仍需等待额度重置' :
            openAIAccountHold(id)?.reason === 'rate_limited' || summary.manual_cooldown?.until > Date.now()
              ? '本地状态已恢复，仍在限流期' :
            summary.status !== 'running' ? '本地状态已恢复，请先启动账号' :
            !summary.has_token ? '本地状态已恢复，请检查登录状态' :
            summary.proxy?.blocked_reason ? '本地状态已恢复，请检查代理' : null
          result.data.warning = blocked
          result.data.temp_unschedulable_reason = summary.temp_unschedulable_reason
          result.data.temp_unschedulable_until = summary.temp_unschedulable_until
          wakeOpenAIWaiter(id)
        }
        return json(res, 200, result)
      }
      // POST /api/panel/vms/:id/circuit/reset — close a tripped Claude unit circuit
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/circuit\/reset$/.test(p)) {
        const id = decodeURIComponent(p.split('/')[4])
        const result = panel.resetVmCircuit({ cfg, poolScheduler: ctx.poolScheduler, id })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }
      // POST /api/panel/vms/:id/activate
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/activate$/.test(p)) {
        const id = p.split('/')[4]
        if (!getVm(cfg.paths.project, id)) {
          const e = makeError({
            type: ErrorType.NOT_FOUND,
            code: ErrorCode.VM_NOT_FOUND,
            message: 'vm not found',
            status: 404,
          })
          return json(res, e.status, { ok: false, error: e.body.error })
        }
        return json(res, 200, panel.ok(activateVmSlot(id)))
      }

      // DELETE /api/panel/vms/:id — remove VM record, cli-home, unbind proxy
      if (req.method === 'DELETE' && /^\/api\/panel\/vms\/[^/]+$/.test(p)) {
        const id = p.split('/')[4]
        if (!isValidVmId(id)) {
          return json(res, 400, { ok: false, error: { message: 'invalid vm id' } })
        }
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        return await withVmLock(vmPath, async () => {
          if (!fs.existsSync(vmPath)) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          const active = getActiveVmId(cfg.paths.project)
          if (active === id && listVms(cfg.paths.project).some((vm) => vm.id !== id)) {
            return json(res, 409, { ok: false, error: { message: 'cannot delete active VM, switch active first' } })
          }
          const vm = getVm(cfg.paths.project, id)
          if (denyIfUserCannotDeleteVm(req, res, vm, json)) return true
          if (!vm || vm.id !== id) {
            return json(res, 409, { ok: false, error: { code: 'vm_record_invalid', message: '账号记录无效' } })
          }
          const host = slotHost(vm)
          const native = host.kind === 'local' && (usesOfficialNativeCodex(vm) || vm.claude_backend === 'original_cli')
          try {
            const gone = native
              ? await manageCodexAccountContainer('remove', vm, { force: true, projectRoot: cfg.paths.project })
              : await destroySlot(vm)
            if (!gone?.ok) {
              const code = gone?.code || (host.kind === 'node' ? 'remote_destroy_failed' : 'container_destroy_failed')
              console.warn('[account-delete] container removal failed', { vm_id: id, code })
              return json(res, 409, { ok: false, error: {
                code, message: host.kind === 'node' && gone?.error ? gone.error : '无法删除账号容器，请重试',
              } })
            }
          } catch (error) {
            console.warn('[account-delete] container removal failed', { vm_id: id, code: error.code || error.name })
            return json(res, 409, { ok: false, error: { code: 'container_destroy_failed', message: '无法删除账号容器，请重试' } })
          }
          // Detach the old profile before yielding so a later account can safely reuse the ID.
          const home = path.join(path.dirname(vmPath), id)
          const detached = path.join(path.dirname(vmPath), `.${id}.deleted.${randomUUID()}`)
          let cleanupPath
          try {
            fs.renameSync(home, detached)
            cleanupPath = detached
          } catch (error) {
            if (error.code !== 'ENOENT') {
              console.warn('[account-delete] profile detach failed', { vm_id: id, code: error.code })
              return json(res, 500, { ok: false, error: {
                code: 'account_profile_detach_failed', message: '无法清理账号目录，请重试',
              } })
            }
          }
          fs.unlinkSync(vmPath)
          // detach this VM only — do not unbind other slots sharing the SOCKS5
          try {
            proxyPool.unbindVm(id)
          } catch {}
          invalidateVmSlotReadCache(cfg.paths.project, id)
          try {
            vmTestSchedule.remove(id)
          } catch {}
          if (getActiveVmId(cfg.paths.project) === id) {
            clearActiveVm(cfg.paths.project)
            try {
              clearActiveVmFromDb()
            } catch {}
            try {
              reloadActiveVm(cfg)
            } catch {}
          }
          // drop the DB credential mirror row too
          try {
            removeVmFromDb(id)
          } catch {}
          // optional chat side files
          try {
            const chat = path.join(cfg.paths.project, 'vms', `${id}-chat.json`)
            if (fs.existsSync(chat)) fs.unlinkSync(chat)
          } catch {}
          if (cleanupPath) {
            try {
              await fs.promises.rm(cleanupPath, { recursive: true, force: true, maxRetries: 2 })
            } catch (error) {
              console.warn('[account-delete] profile cleanup failed', { vm_id: id, code: error.code || error.name })
            }
          }
          return json(res, 200, panel.ok({ deleted: id }))
        })
      }
      // POST /api/panel/vms/:id/reset — destroy container + home, recreate same slot
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/reset$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const body = await readBody(req, 32 * 1024).catch(() => null)
        const mode = body?.mode
        if (mode !== 'keep' && mode !== 'traits')
          return json(res, 400, { ok: false, error: { code: 'invalid_reset_mode', message: '请选择重建方式' } })
        return await withVmLock(vmPath, async () => {
          if (!fs.existsSync(vmPath)) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          const prev = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
          if (prev.id !== id) return json(res, 409, { ok: false, error: { message: '账号记录与目录不匹配' } })
          const gone = await destroySlot(prev)
          if (!gone.ok) {
            return json(res, 500, { ok: false, error: { message: gone.error || 'destroy failed', code: gone.code } })
          }
          let { vm } = recreateVmFiles(cfg.paths.project, prev, { mode })
          try {
            invalidateLiveCredentialCache()
          } catch {}
          if (!hasBoundExit(vm.proxy)) {
            try {
              const allocated = proxyPool.ensureBoundToVm(id, prev.proxy?.id)
              if (allocated) {
                bindVmProxy(cfg.paths.project, id, proxyPool.getProxyForVm(id))
                adoptVmProxyBinding(vm, getVm(cfg.paths.project, id))
              }
            } catch {}
          }
          if (!hasBoundExit(vm.proxy)) {
            vm =
              patchVmRecord(cfg.paths.project, id, {
                status: 'stopped',
                schedulable: false,
                schedule_disabled_reason: 'slot SOCKS5 proxy is required',
              }) || vm
            return json(res, 409, {
              ok: false,
              error: { code: 'proxy_required', message: 'No healthy SOCKS5 is available for this VM' },
              vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
              destroyed: gone.action,
            })
          }
          // A new identity has no official credentials until the user logs in again.
          if (usesOfficialNativeCodex(vm) && !fs.existsSync(path.join(cfg.paths.project, 'vms', id, 'codex-native-home/auth.json'))) {
            vm = patchVmRecord(cfg.paths.project, id, {
              status: 'stopped',
              schedulable: false,
              schedule_disabled_reason: vm.schedule_disabled_reason || 'no_credential',
            }) || vm
            return json(res, 200, panel.ok({
              vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
              destroyed: gone.action,
              recreated: true,
              mode,
            }))
          }
          const boot = await startSlotReady(vm, cfg.paths.project, { recreate: true, routing: ctx.routingConfig })
          if (!boot.ok) {
            vm =
              patchVmRecord(cfg.paths.project, id, {
                status: 'stopped',
                schedulable: false,
                schedule_disabled_reason: boot.error || 'runtime start failed',
              }) || vm
            if (gone.action !== 'absent') {
              return json(res, 500, {
                ok: false,
                error: { message: boot.error || 'runtime start failed', code: boot.code },
                vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
                destroyed: gone.action,
              })
            }
            return json(
              res,
              200,
              panel.ok({
                vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
                destroyed: gone.action,
                recreated: true,
                mode,
                runtime: panel.publicSlotBoot(boot),
              }),
            )
          }
          vm =
            patchVmRecord(cfg.paths.project, id, {
              status: 'running',
              schedulable: mode === 'keep' ? vm.schedulable !== false && !vm.schedule_disabled_reason : false,
              schedule_disabled_reason: mode === 'keep' ? vm.schedule_disabled_reason || null : 'no_credential',
            }) || vm
          return json(
            res,
            200,
            panel.ok({
              vm: summarizeVm(getVm(cfg.paths.project, id) || vm),
              destroyed: gone.action,
              recreated: true,
              mode,
              boot: panel.publicSlotBoot(boot),
            }),
          )
        })
      }

      // POST /api/panel/vms/:id/credential/clear - drop the account, keep the slot.
      // local patch (patches/clear-credential): clear the credential only; the slot
      // and its container stay exactly as they are, so a new account can be
      // imported into the same slot afterwards.
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/credential\/clear$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
        }
        await readBody(req, 32 * 1024).catch(() => ({}))
        return await withVmLock(vmPath, async () => {
          if (!fs.existsSync(vmPath)) {
            return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
          }
          const prev = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
          prev.id = prev.id || id
          const slotDir = path.join(cfg.paths.project, 'vms', id)
          const removed = []
          for (const file of [
            path.join(slotDir, 'codex-credentials.json'),
            path.join(slotDir, 'cli-home', '.codex', 'auth.json'),
            path.join(slotDir, 'cli-home', '.claude', 'credentials.json'),
            path.join(slotDir, 'cli-home', '.claude', '.credentials.json'),
          ]) {
            try {
              if (fs.existsSync(file)) {
                fs.rmSync(file, { force: true })
                removed.push(path.relative(cfg.paths.project, file))
              }
            } catch {}
          }
          const vm =
            patchVmRecord(cfg.paths.project, id, (record) => {
              record.email = null
              record.account_uuid = null
              record.org_uuid = null
              record.expires_at = null
              record.codex = {}
              record.claude = {}
              record.worker_credential = null
              record.refresh_status = null
              record.refresh_error = null
              record.restriction_reason = null
              record.restriction_until = null
              record.schedulable = false
              record.schedule_disabled_reason = 'no_credential'
              return record
            }) || prev
          try {
            invalidateLiveCredentialCache()
          } catch {}
          // The kernel still holds the old token in memory: stop it, then bring a
          // credential-less kernel back so the slot matches an empty slot.
          const kernel = { stopped: false, restarted: false, error: null }
          try {
            kernel.stopped = !!stopCodexKernel(id)
            if (isCodexVm(vm)) {
              const started = await ensureCodexKernel(slotExec(cfg.paths.project, getVm(cfg.paths.project, id) || vm), {
                timeoutMs: 8000,
              })
              kernel.restarted = !!started?.ok
              if (!started?.ok) kernel.error = started?.reason || 'codex_kernel_start_failed'
            }
          } catch (e) {
            kernel.error = String(e?.message || e).slice(0, 160)
          }
          try {
            const repo = ctx.accountQuota?.repo
            const row = repo && typeof repo.get === 'function' ? repo.get(id) : null
            if (row && typeof repo.save === 'function') repo.save({ ...row, email: null, name: id })
          } catch {}
          const saved = getVm(cfg.paths.project, id) || vm
          return json(
            res,
            200,
            panel.ok({
              cleared: { vm_id: id, files: removed, kernel },
              vm: summarizeVm(saved, cfg.paths.project, ctx.routingConfig),
            }),
          )
        })
      }

      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/package$/.test(p)) {
        const id = p.split('/')[4]
        const result = exportVmPackage(cfg.paths.project, id, proxyPool)
        if (!result.ok) return json(res, result.status || 404, { ok: false, error: result.error })
        return json(res, 200, panel.ok(result.package))
      }
      if (req.method === 'PUT' && /^\/api\/panel\/vms\/[^/]+\/package$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 256 * 1024).catch(() => null)
        const current = getVm(cfg.paths.project, id)
        if (current?.status === 'running')
          return json(res, 409, { ok: false, error: { code: 'account_in_use', message: '请在账号停止后再导入' } })
        await assertBrowserProxyMutable(cfg.paths.project, [id])
        const result = await commitVmPackage({
          projectRoot: cfg.paths.project,
          parsed: parseVmPackage(body),
          mode: 'update',
          targetId: id,
          owner: { role: panelIdentity(req).role, userId: req.panelUserId },
          proxyPool,
        })
        if (!result.ok) return json(res, result.status, { ok: false, error: result.error })
        await fillTimezoneFromExit(id)
        const saved = getVm(cfg.paths.project, id) || result.vm
        return json(
          res,
          200,
          panel.ok({
            vm: summarizeVm(saved, cfg.paths.project, ctx.routingConfig),
            worker_reload: null,
          }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/vms/package') {
        const body = await readBody(req, 256 * 1024).catch(() => null)
        const parsed = parseVmPackage(body)
        const ident = panelIdentity(req)
        if (parsed.ok && ident.role === 'user') {
          const ownerId = normalizeOwnerId(req.panelUserId)
          const quota = clampVmCreateQuota(panelUsers.getById(ownerId)?.vm_create_quota, 0)
          const used = countUserCreatedVms(listVms(cfg.paths.project), ownerId)
          if (!ownerId || quota <= 0 || used >= quota) {
            return json(res, 403, {
              ok: false,
              error: { code: 'vm_create_quota_exceeded', message: '自建虚拟机数量已达上限' },
            })
          }
        }
        const historic = (accountQuota?.snapshot?.().accounts || []).flatMap((a) => [
          { id: a.vm_id },
          { id: a.account_id },
        ])
        const result = await commitVmPackage({
          projectRoot: cfg.paths.project,
          parsed,
          mode: 'create',
          owner: { role: ident.role, userId: req.panelUserId },
          proxyPool,
          occupied: historic,
        })
        if (!result.ok) return json(res, result.status, { ok: false, error: result.error })
        await fillTimezoneFromExit(result.vm.id)
        const saved = getVm(cfg.paths.project, result.vm.id) || result.vm
        return json(
          res,
          result.status,
          panel.ok({
            vm: summarizeVm(saved, cfg.paths.project, ctx.routingConfig),
            renamed_from: result.renamed_from,
            start_error: null,
            official_cc_bootstrap: null,
            probe: null,
          }),
        )
      }

      // Standalone creation and login use the same stopped Docker browser environment.
      if (req.method === 'POST' && p === '/api/panel/vms/create') {
        const body = await readBody(req, 32 * 1024)
        if (body.platform && !['openai', 'gpt', 'codex'].includes(body.platform))
          return json(res, 400, {
            ok: false,
            error: { code: 'unsupported_platform', message: 'Unsupported account platform' },
          })
        body.platform = 'openai'
        body.family = 'codex'
        const existing = listVms(cfg.paths.project)
        // Usage, billing and account rows stay keyed by a deleted VM's id; handing that
        // id to a new slot makes it show the old account and spend. Auto-numbering skips them.
        const historic = (accountQuota?.snapshot?.().accounts || []).flatMap((a) => [
          { id: a.vm_id },
          { id: a.account_id },
        ])
        const idx = nextNumericIndex([...existing, ...historic])
        const rawId = body.id || 'vm-' + padVm(idx)
        const id = String(rawId).replace(/[^a-zA-Z0-9_-]/g, '')
        if (!isValidVmId(id)) return json(res, 400, { ok: false, error: { message: 'invalid id' } })
        const vmsDir = path.join(cfg.paths.project, 'vms')
        fs.mkdirSync(vmsDir, { recursive: true })
        const vmPath = path.join(vmsDir, id + '.json')
        if (fs.existsSync(vmPath)) {
          return json(res, 409, { ok: false, error: { message: 'vm id exists' } })
        }
        const ident = panelIdentity(req)
        if (ident.role === 'user') {
          const ownerId = normalizeOwnerId(req.panelUserId)
          const quota = clampVmCreateQuota(panelUsers.getById(ownerId)?.vm_create_quota, 0)
          const used = countUserCreatedVms(existing, ownerId)
          if (!ownerId || quota <= 0 || used >= quota) {
            return json(res, 403, {
              ok: false,
              error: { code: 'vm_create_quota_exceeded', message: '自建虚拟机数量已达上限' },
            })
          }
        }
        let browserEnvironment
        try {
          const selection = body.browser === undefined ? { kernel: browserCatalog(cfg.paths.project)[0]?.id } : body.browser
          browserEnvironment = browserSelection(cfg.paths.project, selection)
        } catch (e) {
          return json(res, e.status || 400, { ok: false, error: { message: e.message } })
        }
        if (body.node_id || (body.kernel && body.kernel !== 'ubuntu-24.04'))
          return json(res, 400, { ok: false, error: { message: 'Docker 浏览器当前仅支持本机 Ubuntu 环境' } })
        const wantKernel = 'ubuntu-24.04'
        const nodeId = body.node_id ? String(body.node_id) : null
        const vmDefaults = normalizeVmConfig(ctx.routingConfig?.vm)
        if (body.runtime_type != null && body.runtime_type !== 'docker')
          return json(res, 400, {
            ok: false,
            error: { code: 'unsupported_runtime', message: '虚拟机功能已移除，仅支持 Docker' },
          })
        const runtime = 'docker'
        let customHardware
        try {
          customHardware = body.hardware === undefined ? null : validateDockerHardware(body.hardware)
        } catch (error) {
          return json(res, 400, { ok: false, error: { message: error.message } })
        }
        let machine
        try {
          machine = resolveMachineSpec({ config: vmDefaults, overrides: body.machine, runtime })
        } catch (error) {
          if (error?.status === 400 || error?.code === 'invalid_machine') {
            return json(res, 400, {
              ok: false,
              error: { type: 'invalid_request_error', code: 'invalid_machine', message: error.message },
            })
          }
          throw error
        }
        let pickedProxyId = typeof body.proxy_id === 'string' ? body.proxy_id.trim() : ''
        if (pickedProxyId && isLocalEgressId(pickedProxyId)) {
          // Local egress is per VPS: a generic pick resolves to the target machine's own row.
          const resolved = proxyPool.resolveLocalTarget(pickedProxyId, nodeId || null)
          if (!resolved.ok) {
            return json(res, 409, {
              ok: false,
              error: { code: resolved.error, message: LOCAL_PROXY_MISMATCH_MESSAGE },
            })
          }
          pickedProxyId = resolved.id
        }
        if (pickedProxyId) {
          const row = proxyPool.snapshot().proxies.find((proxy) => proxy.id === pickedProxyId)
          const owner = ident.role === 'user' ? normalizeOwnerId(req.panelUserId) : null
          if (!row || !canBindProxyToVm(row, { owner_user_id: owner }, { role: ident.role })) {
            return json(res, 404, {
              ok: false,
              error: { code: 'proxy_not_found', message: '所选出口不存在或不能绑到此槽位' },
            })
          }
          const used = Array.isArray(row.bound_vm_ids) ? row.bound_vm_ids.length : 0
          if (!row.enabled || ['dead', 'fail'].includes(row.status) || row.blocked_reason || used >= (row.bind_limit || 5)) {
            return json(res, 409, {
              ok: false,
              error: { code: 'proxy_unavailable', message: '所选出口已失效或已绑满' },
            })
          }
        }
        if (browserEnvironment && ['timezone', 'region', 'zone', 'locale'].some((key) => body[key] != null))
          return json(res, 400, { ok: false, error: { message: '时区、区域和语言由绑定代理决定，不接受手动覆盖' } })
        const requestedTimezone = browserEnvironment ? null : validTimezone(body.timezone)
        const requestedLocale = body.locale == null || body.locale === '' ? STANDARD_LOCALE : String(body.locale)
        if (!SLOT_LOCALES.includes(requestedLocale)) {
          return json(res, 400, {
            ok: false,
            error: { code: 'invalid_locale', message: `语言必须是 ${SLOT_LOCALES.join('、')}` },
          })
        }
        let generated
        try {
          generated = assignComputerFingerprint(
            cfg.paths.project,
            {
              id,
              kernel: wantKernel,
              timezone: requestedTimezone,
              locale: requestedLocale,
              runtime: { type: runtime },
            },
            { taken: takenFingerprintKeys(existing) },
          )
        } catch (e) {
          return json(res, 400, {
            ok: false,
            error: {
              code: e.code || 'computer_create_failed',
              message: String(e.message || e),
            },
          })
        }
        const vm = {
          id,
          name: body.name || padVm(idx),
          status: 'stopped',
          ...(browserEnvironment ? { browser_environment: browserEnvironment } : {}),
          kernel: wantKernel,
          timezone: requestedTimezone || null,
          // Only an explicit zone is a pin. An empty zone stays unset so the
          // next SOCKS5 bind can write the exit node's detected timezone.
          timezone_source: browserEnvironment ? 'proxy_geo' : requestedTimezone ? 'manual' : 'auto',
          ...(browserEnvironment ? { locale_source: 'proxy_geo', region_source: 'proxy_geo' } : {}),
          locale: generated.locale || STANDARD_LOCALE,
          region: body.region || body.zone || null,
          note: body.note || `${(OS_CATALOG[wantKernel] || {}).pretty || wantKernel} · Go slot worker`,
          proxy: null,
          policy: {
            maxConcurrency: 0,
            concurrencyOverride: false,
            maxRpm: 0,
            rpmOverride: false,
            maxSessions: 0,
            sessionsOverride: false,
            weight: Math.max(1, Math.min(100, Number(body.weight ?? 1))),
            inflight: 0,
          },
          fingerprint: applyGeneratedFingerprint({}, generated),
          stats: {},
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          schedulable: false,
          schedule_disabled_reason: 'no_credential',
          proxy_cli_enabled: body.proxy_cli_enabled === true,
          proxy_required: false,
          seed_policy: standardSeedPolicy(),
          runtime: { type: runtime },
          machine,
        }
        if (ident.role === 'user') {
          vm.owner_user_id = normalizeOwnerId(req.panelUserId)
          vm.origin = VM_ORIGIN.userCreated
        } else {
          vm.owner_user_id = null
          vm.origin = VM_ORIGIN.platform
        }
        if (nodeId) vm.node_id = nodeId
        stampVmKind(vm, body)
        vm.codex_backend = 'official_native'
        vm.native_handoff_required = false
        const openaiPolicy = normalizeOpenAIQuotaPolicy(ctx.routingConfig?.codex?.quota)
        const explicitConcurrency =
          Object.prototype.hasOwnProperty.call(body, 'max_concurrency') ||
          Object.prototype.hasOwnProperty.call(body, 'maxConcurrency')
        const explicitRpm =
          Object.prototype.hasOwnProperty.call(body, 'max_rpm') || Object.prototype.hasOwnProperty.call(body, 'maxRpm')
        const explicitSessions = Object.prototype.hasOwnProperty.call(body, 'max_sessions')
        const readField = (snake, camel) =>
          Object.prototype.hasOwnProperty.call(body, snake) ? body[snake] : body[camel]
        const hasField = (snake, camel) =>
          Object.prototype.hasOwnProperty.call(body, snake) || Object.prototype.hasOwnProperty.call(body, camel)
        const rawConcurrency = readField('max_concurrency', 'maxConcurrency')
        const rawRpm = readField('max_rpm', 'maxRpm')
        const rawSessions = body.max_sessions
        const validInteger = (value, min, max) =>
          typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= min && value <= max
        const invalidCreate = (value, min, max) => value !== null && !validInteger(value, min, max)
        if (isCodexVm(vm)) {
          if (
            (explicitConcurrency && invalidCreate(rawConcurrency, 1, 256)) ||
            (explicitRpm && invalidCreate(rawRpm, 0, 1e6)) ||
            (explicitSessions && invalidCreate(rawSessions, 0, 256))
          ) {
            return json(res, 400, {
              ok: false,
              error: {
                code: 'invalid_create_schedule',
                message: 'OpenAI scheduling values must be finite integers in range',
              },
            })
          }
          vm.policy.maxConcurrency =
            explicitConcurrency && rawConcurrency !== null ? rawConcurrency : openaiPolicy.max_concurrency
          vm.policy.concurrencyOverride = explicitConcurrency && rawConcurrency !== null
          vm.policy.maxRpm = explicitRpm && rawRpm !== null ? rawRpm : openaiPolicy.max_rpm
          vm.policy.rpmOverride = explicitRpm && rawRpm !== null
          vm.policy.maxSessions = explicitSessions && rawSessions !== null ? rawSessions : openaiPolicy.max_sessions
          vm.policy.sessionsOverride = explicitSessions && rawSessions !== null
        } else {
          if (
            (explicitConcurrency && invalidCreate(rawConcurrency, 0, 256)) ||
            (explicitRpm && invalidCreate(rawRpm, 0, 1e6)) ||
            explicitSessions
          ) {
            return json(res, 400, {
              ok: false,
              error: {
                code: 'invalid_create_schedule',
                message: 'Claude scheduling values are invalid or unsupported',
              },
            })
          }
          vm.policy.maxConcurrency = explicitConcurrency
            ? rawConcurrency
            : Number(ctx.routingConfig?.concurrency?.default_max_per_account ?? 2)
          vm.policy.concurrencyOverride = explicitConcurrency
          vm.policy.maxRpm = explicitRpm ? rawRpm : Number(ctx.routingConfig?.concurrency?.default_max_rpm ?? 0)
          vm.policy.rpmOverride = explicitRpm
        }
        if (
          customHardware &&
          (Object.keys(customHardware.resources).length || Object.keys(customHardware.identity).length)
        ) {
          try {
            await applyDockerHardware(cfg.paths.project, { ...vm, status: 'stopped' }, customHardware, {
              persist: (_root, _id, patch) => Object.assign(vm, patch(vm)),
            })
            vm.hardware_restart_required = false
          } catch (error) {
            return json(res, error.status || 500, {
              ok: false,
              error: { message: error.status ? error.message : '设备资料初始化失败' },
            })
          }
        }
        let allocated = null
        const releaseCreateBinding = () => {
          if (!browserEnvironment) return
          try { proxyPool.unbindVm(id) }
          catch (error) {
            console.error('[account-create] proxy rollback failed', { vm_id: id, code: error.code || error.name })
          }
        }
        if (browserEnvironment) {
          try {
            if (pickedProxyId) {
              const bound = proxyPool.bind(pickedProxyId, id)
              if (!bound.ok) return json(res, 409, { ok: false, error: {
                code: bound.error || 'proxy_bind_failed', message: '所选代理无法绑定',
              } })
              allocated = bound.proxy
            } else {
              allocated = proxyPool.allocateForVm(id, { ownerUserId: vm.owner_user_id, role: ident.role })
            }
            if (allocated) applyVmProxyBinding(vm, proxyPool.getProxyForVm(id))
            if (!vm.proxy_cli_enabled || !hasBoundExit(vm.proxy)) {
              if (allocated) releaseCreateBinding()
              return json(res, 409, { ok: false, error: {
                code: 'proxy_required', message: '没有可绑定的代理，请添加代理或释放绑定名额',
              } })
            }
          } catch (error) {
            releaseCreateBinding()
            console.error('[account-create] proxy binding failed', { vm_id: id, code: error.code || error.name })
            return json(res, 503, { ok: false, error: { code: 'proxy_bind_failed', message: '代理绑定失败' } })
          }
        }
        try {
          if (isCodexVm(vm)) installNativeAccountRelease(cfg.paths.project, vm)
        } catch (error) {
          releaseCreateBinding()
          console.error('[account-create] official client installation failed', {
            vm_id: id,
            code: error?.code || 'official_release_invalid',
          })
          return json(res, 503, {
            ok: false,
            error: {
              code: 'official_client_install_failed',
              message: '官方 Codex 客户端安装失败，请检查服务端已发布的安装包后重试',
            },
          })
        }
        try {
          writeGuestMachineIdFile(cfg.paths.project, id, vm.fingerprint.guest_machine_id)
          atomicWriteJson(vmPath, vm, { mode: 0o600 })
        } catch (error) {
          releaseCreateBinding()
          throw error
        }
        try {
          seedFreshCliHome(cfg.paths.project, vm)
        } catch (e) {}
        await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, id)
        const saved = getVm(cfg.paths.project, id) || vm
        return json(
          res,
          200,
          panel.ok({
            vm: panel.publicVmBootView(summarizeVm(saved, cfg.paths.project, ctx.routingConfig)),
            allocated_proxy: panel.publicAllocatedProxy(proxyPool, allocated, {
              nodeId: saved.node_id || nodeId || null,
              role: ident.role,
              nodes: clusterNodesOf(ctx),
            }),
          }),
        )
      }
      // POST /api/panel/vms/:id/start
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/start$/.test(p)) {
        const id = p.split('/')[4]
        const started = await powerOnSlot({
          projectRoot: cfg.paths.project,
          id,
          proxyPool,
          routing: ctx.routingConfig,
          fillTimezone: fillTimezoneFromExit,
        })
        if (!started.ok) {
          return json(res, started.status, { ok: false, error: { code: started.code, message: started.error } })
        }
        const { vm, bound, boot } = started
        return json(
          res,
          200,
          panel.ok({
            vm: panel.publicVmBootView(summarizeVm(vm, cfg.paths.project, ctx.routingConfig)),
            allocated_proxy: panel.publicAllocatedProxy(proxyPool, bound, {
              nodeId: vm.node_id || null,
              role: panelIdentity(req).role,
              nodes: clusterNodesOf(ctx),
            }),
            runtime: panel.publicRuntimeView(vm.runtime) || GATEWAY_CAPABILITIES.runtime,
            kernel: GATEWAY_CAPABILITIES.kernel,
            boot: panel.publicSlotBoot(boot),
          }),
        )
      }
      // GET /api/panel/vms/:id/diagnose — read-only check of every service the slot hop needs
      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/diagnose$/.test(p)) {
        const vm = getVm(cfg.paths.project, p.split('/')[4])
        if (!vm) return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'vm not found' } })
        const diagnosis = await diagnoseSlotServices(vm, {
          projectRoot: cfg.paths.project,
          routing: ctx.routingConfig,
          watchdog: ctx.kernelWatchdog,
          internal: panelIdentity(req).role === 'admin',
        })
        return json(res, 200, panel.ok(diagnosis))
      }
      // POST /api/panel/vms/:id/recover — power cycle (stop → start) plus a fresh diagnosis
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/recover$/.test(p)) {
        const recovered = await recoverSlot({
          projectRoot: cfg.paths.project,
          id: p.split('/')[4],
          proxyPool,
          routing: ctx.routingConfig,
          fillTimezone: fillTimezoneFromExit,
          watchdog: ctx.kernelWatchdog,
          internal: panelIdentity(req).role === 'admin',
        })
        if (!recovered.ok) {
          return json(res, recovered.status, { ok: false, error: { code: recovered.code, message: recovered.error } })
        }
        return json(res, 200, panel.ok(recovered.report))
      }
      // POST /api/panel/vms/:id/stop
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/stop$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const target = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
        const halt = await stopSlot(target)
        if (!halt.ok) return json(res, 500, { ok: false, error: { message: halt.error || 'runtime stop failed' } })
        const vm = patchVmRecord(cfg.paths.project, id, (record) => ({
          status: 'stopped',
          schedulable: false,
          schedule_disabled_reason: 'stopped',
          ...(record.browser_environment ? { browser_environment: { ...record.browser_environment, state: 'stopped' } } : {}),
          ...(halt.runtime ? { runtime: usesOfficialNativeCodex(target)
            ? { ...record.runtime, pid: null, stopped: true }
            : halt.runtime } : {}),
        }))
        if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        return json(
          res,
          200,
          panel.ok({
            vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
            runtime: panel.publicRuntimeView(vm.runtime) || GATEWAY_CAPABILITIES.runtime,
            kernel: GATEWAY_CAPABILITIES.kernel,
            halt: panel.publicSlotBoot(halt),
          }),
        )
      }

      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/export\/cpa$/.test(p)) {
        const id = p.split('/')[4]
        try {
          const document = exportCodexCpa(cfg.paths.project, getVm(cfg.paths.project, id))
          res.setHeader('cache-control', 'no-store')
          res.setHeader('content-disposition', 'attachment; filename="codex-' + id + '.json"')
          return json(res, 200, document)
        } catch (error) {
          return json(res, error.status || 500, {
            ok: false,
            error: { code: error.code || 'cpa_export_failed', message: error.status ? error.message : 'CPA 导出失败' },
          })
        }
      }

      // POST /api/panel/vms/import
      // workflow: create VM → allocate proxy → import sessionKey (via SOCKS) → start
      if (req.method === 'POST' && p === '/api/panel/vms/import') {
        const body = await readBody(req, 1024 * 1024)
        const sessionKey = body.sessionKey || body.session_key || body.sid || ''
        const accessToken = body.access_token || body.token || ''
        const apiKeyRaw = body.api_key || body.apiKey || ''
        const requestedType = body.type || body.credential_mode || body.scope || ''
        const vmId = body.vm_id || body.id || null
        const exportDoc = body.sub2api || body.account || body
        try {
          if (!isValidVmId(vmId)) {
            return json(res, 400, { ok: false, error: { message: 'vm_id required (先创建虚拟机)' } })
          }
          const vmPath = path.join(cfg.paths.project, 'vms', `${vmId}.json`)
          if (!fs.existsSync(vmPath) || userMissesVmId(req, cfg.paths.project, vmId)) {
            return json(res, 404, { ok: false, error: { message: 'vm not found, 请先创建种子虚拟机' } })
          }
          const existing = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
          existing.id = existing.id || vmId

          const parsed = parseCodexImportPayload(body)
          if (!parsed.ok) {
            return json(res, 400, {
              ok: false,
              error: { code: parsed.error || 'invalid_codex_credential', message: parsed.message },
            })
          }
          const account = { ...parsed.account }
          const committed = await withVmLock(vmPath, () => commitImportedCodexVm({
            cfg,
            vmPath,
            existing,
            account,
            catalogClientVersion: ctx.routingConfig.codex?.catalog_client_version,
            routingConfig: ctx.routingConfig,
          }))
          return json(res, 200, panel.ok(committed))
        } catch (e) {
          const fail = {
            status: e.status || 400,
            error: {
              code: e.code || 'invalid_codex_credential',
              message: e.message || 'Codex credential import failed',
            },
          }
          return json(res, fail.status, { ok: false, error: fail.error })
        }
      }

      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/oauth\/to-setup-token$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
        }
        const existing = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
        existing.id = existing.id || id

        return json(res, 409, {
          ok: false,
          error: {
            code: 'credential_kind_mismatch',
            message: 'Codex 槽不能转为 Claude Setup Token',
          },
        })
      }

      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/oauth\/refresh$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
        }
        const vm = getVm(cfg.paths.project, id)
        if (usesOfficialNativeCodex(vm)) {
          try {
            await callNativeAccount({ projectRoot: cfg.paths.project, vmId: id, operation: 'auth_refresh' })
            clearAccountLoginGuard(cfg.paths.project, id)
            return json(res, 200, panel.ok({ ok: true, refreshed: true, source: 'official_codex_client' }))
          } catch (error) {
            if (error.status === 401 || error.code === 'login_required')
              observeAccountFailure(cfg.paths.project, id, { status: 401 })
            return json(res, error.status || 502, {
              ok: false,
              error: {
                code: error.code || 'native_refresh_failed',
                message: error.message || 'Codex 客户端凭证刷新失败',
                refresh_reason: error.refresh_reason,
                upstream_status: error.upstream_status,
              },
            })
          }
        }

        return json(res, 409, {
          ok: false,
          error: {
            code: 'official_client_required',
            message: '请先为账号配置官方 Codex 客户端',
          },
        })
      }
      if (req.method === 'GET' && p === '/api/panel/oauth') {
        return json(res, 200, panel.ok(await oauthStatusWithWorker()))
      }

      // POST /api/panel/probe
      if (req.method === 'POST' && p === '/api/panel/probe') {
        const body = await readBody(req, 4096).catch(() => ({}))
        const hop = body?.hop ?? true
        const force = body?.force ?? true
        const result = await panel.buildProbeAll({ cfg, accountQuota, hop, force })
        return json(res, 200, result)
      }
      if (req.method === 'GET' && p === '/api/panel/health-probe') {
        return json(
          res,
          200,
          panel.ok({
            config: ctx.healthMonitor?.getConfig?.() || ctx.routingConfig.health_probe,
            snapshot: ctx.healthMonitor?.getSnapshot?.() || null,
            snapshots: ctx.healthMonitor?.getSnapshots?.() || null,
          }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/health-probe') {
        const snapshot = await ctx.healthMonitor.runRealProbe()
        return json(
          res,
          200,
          panel.ok({
            config: ctx.healthMonitor.getConfig(),
            snapshot,
            snapshots: ctx.healthMonitor.getSnapshots?.() || null,
          }),
        )
      }
      if (req.method === 'GET' && p === '/api/panel/usage-probe') {
        return json(
          res,
          200,
          panel.ok({
            config: ctx.usageProbeMonitor?.getConfig?.() || ctx.routingConfig.usage_probe,
            snapshot: ctx.usageProbeMonitor?.getSnapshot?.() || null,
          }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/usage-probe') {
        const snapshot = await ctx.usageProbeMonitor.runOnce()
        return json(
          res,
          200,
          panel.ok({
            config: ctx.usageProbeMonitor.getConfig(),
            snapshot,
          }),
        )
      }
      // GET /api/panel/usage
      if (req.method === 'GET' && p === '/api/panel/usage') {
        return json(res, 200, panel.buildUsage({ accountQuota, cfg, requestLog }))
      }
      // GET /api/panel/models
      if (req.method === 'GET' && p === '/api/panel/models') {
        return json(res, 200, panel.ok(await fetchWorkerModels()))
      }

      if (req.method === 'GET' && p === '/api/panel/model-policy') {
        const platform = String(url.searchParams.get('platform') || 'openai').toLowerCase()
        if (!['openai', 'gpt', 'codex'].includes(platform))
          return json(res, 404, {
            ok: false,
            error: { code: 'feature_removed', message: 'Only GPT account models are available' },
          })

        const pol = getGptModelPolicy()
        const models = listGptPolicyModels()
        return json(
          res,
          200,
          panel.ok({
            policy: pol,
            models,
            effective: models,
            image_tools: listImageToolModels(),
            platform: 'openai',
          }),
        )
      }
      if (req.method === 'PUT' && p === '/api/panel/model-policy') {
        const body = await readBody(req, 2 * 1024 * 1024)
        const platform = String(body.platform || url.searchParams.get('platform') || 'openai').toLowerCase()
        if (!['openai', 'gpt', 'codex'].includes(platform))
          return json(res, 404, {
            ok: false,
            error: { code: 'feature_removed', message: 'Only GPT account models are available' },
          })

        const saved = saveGptModelPolicy(body.policy || body)
        const models = listGptPolicyModels()
        return json(
          res,
          200,
          panel.ok({
            policy: saved,
            models,
            effective: models,
            image_tools: listImageToolModels(),
            platform: 'openai',
          }),
        )
      }
      // POST /api/panel/model-policy/reset
      if (req.method === 'POST' && p === '/api/panel/model-policy/reset') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const platform = String(body.platform || url.searchParams.get('platform') || 'openai').toLowerCase()
        if (!['openai', 'gpt', 'codex'].includes(platform))
          return json(res, 404, {
            ok: false,
            error: { code: 'feature_removed', message: 'Only GPT account models are available' },
          })

        const saved = resetGptModelPolicy()
        const models = listGptPolicyModels()
        return json(
          res,
          200,
          panel.ok({
            policy: saved,
            models,
            effective: models,
            image_tools: listImageToolModels(),
            platform: 'openai',
          }),
        )
      }
      // POST /api/panel/model-policy/sync-codex — ChatGPT GPT catalog via a Codex OAuth slot
      if (req.method === 'POST' && p === '/api/panel/model-policy/sync-codex') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const result = await syncGptCatalog({
          projectRoot: cfg.paths.project,
          vmId: body?.vm_id || body?.vmId || url.searchParams.get('vm_id') || '',
          rotate: true,
          catalogClientVersion:
            body?.catalog_client_version ||
            body?.catalogClientVersion ||
            ctx.routingConfig.codex?.catalog_client_version ||
            'auto',
        })
        if (!result.ok) {
          const status =
            result.error === 'no_codex_slot' ||
            result.error === 'proxy_required' ||
            result.error === 'invalid_request' ||
            result.error === 'invalid_catalog_version'
              ? 400
              : 502
          return json(res, status, {
            ok: false,
            error: { code: result.error, message: result.message || result.error },
            data: {
              vm_id: result.vm_id || null,
              catalog_version: result.catalog_version || null,
              synced: 0,
            },
          })
        }
        return json(
          res,
          200,
          panel.ok({
            policy: getGptModelPolicy(),
            models: listGptPolicyModels(),
            effective: listGptPolicyModels(),
            image_tools: listImageToolModels(),
            platform: 'openai',
            synced: result.synced,
            source: result.source,
            vm_id: result.vm_id,
            catalog_version: result.catalog_version,
            ids: result.ids,
            added: result.added || [],
            catalog_sync: readCatalogSync(),
          }),
        )
      }

      // GET /api/panel/routing
      if (req.method === 'GET' && p === '/api/panel/routing') {
        return json(res, 200, panel.buildRouting({ routingConfig: ctx.routingConfig, stickyRouter }))
      }
      // GET /api/panel/outbound-profile — read-only outbound reference for the global preset
      if (req.method === 'GET' && p === '/api/panel/outbound-profile') {
        return json(res, 200, panel.ok({ profile: buildOutboundProfile(ctx.routingConfig || {}) }))
      }
      // GET /api/panel/persona/preview-vars?timezone= — real template constants for the system prompt preview
      if (req.method === 'GET' && p === '/api/panel/persona/preview-vars') {
        const timezone = validTimezone(url.searchParams.get('timezone')) || 'UTC'
        return json(res, 200, panel.ok({ vars: personaPreviewVars({ timezone }) }))
      }
      // PUT /api/panel/routing
      if (req.method === 'PUT' && p === '/api/panel/routing') {
        const body = await readBody(req, cfg.limits.max_body_bytes)
        const previousRoutingConfig = structuredClone(ctx.routingConfig)
        try {
          validateGatewaySettingsPatch(body, ctx.routingConfig)
          validateConsoleSettingsPatch(body)
          if (body?.codex && Object.prototype.hasOwnProperty.call(body.codex, 'quota')) {
            validateOpenAIQuotaPatch(body.codex.quota)
          }
          validateInferenceWebsocketPatch(body)
        } catch (error) {
          if (error instanceof TypeError || error instanceof RangeError) {
            return json(res, 400, {
              ok: false,
              error: {
                type: 'invalid_request_error',
                code: error.code || 'invalid_settings',
                message: error.message,
              },
            })
          }
          throw error
        }
        if (body && Object.prototype.hasOwnProperty.call(body, 'vm')) {
          const checked = validateVmConfigPatch(body.vm)
          if (!checked.ok) {
            return json(res, 400, {
              ok: false,
              error: { type: 'invalid_request_error', code: 'invalid_vm_config', message: checked.error },
            })
          }
        }
        const personaProblems = [
          ...panel.validatePersonaRoutingPatch(body),
          ...validateInferenceRoutingPatch(body),
          ...validateTelemetryRoutingPatch(body),
        ]
        if (personaProblems.length) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'invalid_persona_template',
              message: personaProblems.join('；'),
              problems: personaProblems,
            },
          })
        }
        const engineRuntime = await prepareInheritedInferenceEngine(body)
        if (!engineRuntime.ok) {
          return json(res, 503, {
            ok: false,
            error: {
              code: engineRuntime.code,
              message: engineRuntime.error,
              failed_vm: engineRuntime.failed_vm,
            },
          })
        }
        const { applied: appliedDuringSwitch, ...publicEngineRuntime } = engineRuntime
        let applied
        try {
          applied = appliedDuringSwitch ?? persistRoutingPatch(body)
        } catch (error) {
          restoreRoutingRuntime(previousRoutingConfig)
          return json(res, 503, {
            ok: false,
            error: { code: 'routing_persist_failed', message: String(error?.message || error) },
          })
        }
        return json(
          res,
          200,
          panel.ok({
            ...publicRoutingNotify(ctx.routingConfig),
            applied_concurrency: applied.concurrency,
            applied_rpm: applied.rpm,
            applied_session_slots: applied.session_slots,
            kernel_persona: applied.kernel_persona || null,
            inference_runtime: publicEngineRuntime,
          }),
        )
      }
      if (req.method === 'GET' && p === '/api/panel/distill') {
        return json(res, 200, panel.ok(reloadDistill()))
      }
      if (req.method === 'PUT' && p === '/api/panel/distill') {
        const body = await readBody(req, 256 * 1024)
        const problems = validateDistillPatch(body)
        if (problems.length) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'invalid_distill_rules',
              message: problems.join('；'),
              problems,
            },
          })
        }
        cfg.distill = saveDistillRules(distillFile(), body)
        return json(res, 200, panel.ok(cfg.distill))
      }
      if (req.method === 'GET' && p === '/api/panel/refusal-guards') {
        return json(res, 200, panel.ok(refusalGuardSnapshot()))
      }
      if (req.method === 'PUT' && p === '/api/panel/refusal-guards') {
        const body = await readBody(req, 8 * 1024).catch(() => ({}))
        const patched = applyRefusalGuardPatch(new SettingsRepo(), body || {})
        if (!patched.ok) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'invalid_refusal_guard',
              message: patched.problems.join('；'),
            },
          })
        }
        return json(res, 200, panel.ok(refusalGuardSnapshot()))
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/refusal-guards\/[0-9a-f]{64}$/i.test(p)) {
        const fp = p.split('/').pop()
        const removed = new RefusalGuardsRepo().remove(fp)
        if (!removed) {
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: 'refusal_guard_not_found', message: '指纹不存在' },
          })
        }
        return json(res, 200, panel.ok(refusalGuardSnapshot()))
      }
      if (req.method === 'DELETE' && p === '/api/panel/refusal-guards') {
        const body = await readBody(req, 8 * 1024).catch(() => ({}))
        if (body?.confirm !== true) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'confirm_required',
              message: '清空拒答缓存须 confirm: true',
            },
          })
        }
        new RefusalGuardsRepo().clear()
        return json(res, 200, panel.ok(refusalGuardSnapshot()))
      }
      if (req.method === 'DELETE' && p === '/api/panel/refusal-device-blocks') {
        const body = await readBody(req, 8 * 1024).catch(() => ({}))
        const repo = new RefusalDeviceBlocksRepo()
        const deviceId = String(body?.device_id || '').trim()
        if (deviceId) {
          if (!repo.remove(deviceId)) {
            return json(res, 404, {
              ok: false,
              error: { type: 'not_found_error', code: 'refusal_device_not_found', message: 'device 不存在' },
            })
          }
          return json(res, 200, panel.ok(refusalGuardSnapshot()))
        }
        if (body?.confirm !== true) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'confirm_required',
              message: '清空 device 封禁须 confirm: true，或传 device_id',
            },
          })
        }
        repo.clear()
        return json(res, 200, panel.ok(refusalGuardSnapshot()))
      }
      if (req.method === 'GET' && p === '/api/panel/protocol-entry') {
        return json(res, 200, panel.ok(requestLog.protocolEntryStats()))
      }
      if (req.method === 'GET' && p === '/api/panel/jev-intercept') {
        return json(res, 200, panel.ok(jevInterceptSnapshot()))
      }
      if (req.method === 'PUT' && p === '/api/panel/jev-intercept') {
        const body = await readBody(req, 64 * 1024).catch(() => ({}))
        const patched = applyJevPatch(new SettingsRepo(), body || {})
        if (!patched.ok) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'invalid_jev_intercept',
              message: patched.problems.join('；'),
            },
          })
        }
        return json(
          res,
          200,
          panel.ok({ ...patched.config, account_scope: jevScopeInventory(patched.config.account_platform_plans) }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/jev-intercept/models') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const current = jevInterceptSnapshot()
        const baseUrl = String(body?.base_url || current.base_url || '').trim()
        const typedKey = String(body?.api_key || '').trim()
        const stored = readJevConfig((key, fallback) => new SettingsRepo().get(key, fallback))
        const apiKey = typedKey || stored.api_keys[0] || ''
        try {
          const listed = await listDecisionModels(baseUrl, apiKey, Number(body?.timeout_ms) || current.timeout_ms)
          return json(res, 200, panel.ok({ models: listed.models, url: listed.url }))
        } catch (error) {
          return json(res, 502, {
            ok: false,
            error: {
              type: 'api_error',
              code: error?.code || 'fetch_models_failed',
              message: error?.message || '获取模型失败',
            },
          })
        }
      }
      if (req.method === 'GET' && p === '/api/panel/notify') {
        return json(
          res,
          200,
          panel.ok(
            ctx.notifyMonitor?.getStatus?.() || {
              config: publicNotifyConfig(ctx.routingConfig.notify),
              snapshot: null,
            },
          ),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/notify/check') {
        const body = await readBody(req, 64 * 1024).catch(() => ({}))
        const digest = body?.digest === true
        const result = await ctx.notifyMonitor.runOnce({ send: true, force: false, digest })
        return json(
          res,
          200,
          panel.ok({
            ...(ctx.notifyMonitor.getStatus() || {}),
            events: result?.events || [],
            dispatched: result?.dispatched || [],
          }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/notify/test') {
        const body = await readBody(req, 64 * 1024)
        const channel = String(body.channel || '').toLowerCase()
        if (channel !== 'email' && channel !== 'telegram' && channel !== 'wecom') {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'missing_field',
              message: 'channel must be email, telegram or wecom',
              param: 'channel',
            },
          })
        }
        const trial = mergeNotifyConfig(ctx.routingConfig.notify, {
          email: body.email,
          telegram: body.telegram,
          wecom: body.wecom,
        })
        try {
          const result = await sendNotifyTest(trial, channel, {
            baseUrl: cfg.base_url,
            snapshot:
              ctx.notifyMonitor?.getSnapshot?.() ||
              (await panel.snapshotAccountPool({
                cfg,
                accountQuota,
                routingConfig: ctx.routingConfig,
                poolScheduler: ctx.poolScheduler,
                proxyPool,
                requestLog,
              })),
          })
          return json(res, 200, panel.ok(result))
        } catch (e) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'notify_test_failed',
              message: String(e?.message || e).slice(0, 180),
            },
          })
        }
      }
      // ---- Proxy Pool ----
      if (req.method === 'GET' && p === '/api/panel/proxies') {
        const ident = panelIdentity(req)
        const snap = proxyPool.panelSnapshot({
          role: ident.role,
          ownerUserId: ident.role === 'user' ? req.panelUserId : undefined,
          vms: listVms(cfg.paths.project, ctx.routingConfig),
          nodes: clusterNodesOf(ctx),
        })
        if (ident.role !== 'admin') delete snap.config.dns_primary
        snap.pool_relay_supported = true
        for (const proxy of snap.proxies) proxy.inference_inflight = openAIProxyInFlight(proxy.id)
        return json(res, 200, panel.ok(snap))
      }
      if (req.method === 'POST' && p === '/api/panel/proxies/local') {
        const result = proxyPool.ensureLocal()
        if (result.created) await ensureProxyEgress(cfg.paths.project, proxyPool.getProxyByIdWithAuth(result.proxy.id))
        // Enabling local egress on a cluster that already has nodes: each VPS gets its row now.
        proxyPool.syncLocalNodes(clusterNodesOf(ctx).map((node) => node.id))
        return json(res, 200, panel.ok(result))
      }
      if (req.method === 'POST' && p === '/api/panel/proxies/import') {
        const body = await readBody(req, 2 * 1024 * 1024)
        if (!body || typeof body !== 'object') {
          return json(res, 400, { ok: false, error: { code: 'invalid_proxy_import', message: '代理导入请求无效' } })
        }
        const text = normalizeProxyImportText(body.text || body.lines || (Array.isArray(body) ? body.join('\n') : ''))
        if (detectProxyImportFormat(text, body.format) === 'yaml') {
          // YAML import is additive: binding is a separate operation that may reload a slot.
          if (body.bind_vm_id || body.vm_id) {
            return json(res, 400, {
              ok: false,
              error: { code: 'yaml_import_bind_unsupported', message: 'YAML 导入只新增代理，请另行选择槽位绑定' },
            })
          }
          try {
            const result = await proxyPool.importYaml(text, {
              ownerUserId: panelIdentity(req).role === 'user' ? req.panelUserId : null,
              routeMode: body.route_mode,
              relayProxyId: body.relay_proxy_id,
              selectedIndexes: body.selected_indexes,
              selectedNames: body.selected_names,
            })
            return json(res, 200, panel.ok({ ...result, bound: null, worker: null, timezone: null }))
          } catch (error) {
            if (!error.status || !error.code) throw error
            return json(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
          }
        }
        const ident = panelIdentity(req)
        const bindVmId = String(body.bind_vm_id || body.vm_id || '').trim()
        if (bindVmId && userMissesVmId(req, cfg.paths.project, bindVmId)) {
          return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        if (bindVmId && !(await browserProxyGuard([bindVmId], res))) return true
        let result
        try {
          result = await proxyPool.importLines(text, {
            fields: body.proxies || body.entries || null,
            host: body.host,
            port: body.port,
            username: body.username ?? body.user,
            password: body.password ?? body.pass,
            ownerUserId: ident.role === 'user' ? req.panelUserId : null,
            routeMode: body.route_mode,
            relayProxyId: body.relay_proxy_id,
          })
        } catch (error) {
          if (!error.status || !error.code) throw error
          return json(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
        }
        let bound = null
        let worker = null
        let timezone = null
        if (bindVmId && result.items?.[0]?.id) {
          const bind = proxyPool.bind(result.items[0].id, bindVmId)
          if (bind.ok) {
            bindVmProxy(cfg.paths.project, bindVmId, proxyPool.getProxyForVm(bindVmId))
            bound = bind.proxy
            // Before the reload: the worker reads vm.timezone when it starts.
            timezone = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, bindVmId, {
              proxyId: result.items[0].id,
            })
            const vm = getVm(cfg.paths.project, bindVmId)
            if (vm?.status === 'running' && process.env.KIN_CRS_MOCK !== '1') {
              setVmSchedulable(cfg.paths.project, bindVmId, false, 'proxy_rebind_worker_reload')
              worker = await reloadSlotReady(getVm(cfg.paths.project, bindVmId), cfg.paths.project, {
                routing: ctx.routingConfig,
              })
              if (worker.ok) restoreSchedulableIfReady(bindVmId)
            }
          }
        }
        return json(res, 200, panel.ok({ ...result, bound, worker, timezone }))
      }
      if (req.method === 'POST' && p === '/api/panel/proxies/geo') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const rows = proxyPool.snapshot().proxies
        if (
          !(await browserProxyGuard(
            rows.flatMap((row) => row.bound_vm_ids || []),
            res,
          ))
        )
          return true
        const result = await proxyPool.detectGeoAll({
          onlyEnabled: body?.only_enabled !== false,
          force: body?.force === true,
        })
        for (const row of rows)
          for (const vmId of row.bound_vm_ids || []) {
            if (getVm(cfg.paths.project, vmId)?.browser_environment?.schema === 1)
              await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, vmId, { proxyId: row.id, detect: false })
          }
        return json(res, 200, panel.ok(result))
      }
      if (req.method === 'POST' && p === '/api/panel/proxies/probe') {
        const result = await proxyPool.probeAll({ onlyEnabled: true })
        return json(res, 200, panel.ok(result))
      }
      if (req.method === 'GET' && p === '/api/panel/proxies/config') {
        const config = proxyPool.snapshot().config
        if (panelIdentity(req).role !== 'admin') delete config.dns_primary
        return json(res, 200, panel.ok(config))
      }
      if (req.method === 'PUT' && p === '/api/panel/proxies/config') {
        const body = await readBody(req, 64 * 1024)
        const previousConfig = proxyPool.snapshot().config
        const result = proxyPool.updateConfig(body)
        if (!result.ok)
          return json(res, 400, {
            ok: false,
            error: { type: 'invalid_request_error', code: result.error, message: result.error, details: result },
          })
        // DNS changes must reach running egress helpers; slots stay intact.
        const egress = []
        if (
          ((body.dns_primary != null && body.dns_primary !== previousConfig.dns_primary) ||
            (body.dns_disable_svcb_https != null &&
              body.dns_disable_svcb_https !== previousConfig.dns_disable_svcb_https)) &&
          egressEnabled() &&
          process.env.KIN_CRS_MOCK !== '1'
        ) {
          const dnsUpstream = dnsUpstreamChain(result.config.dns_primary)
          const dnsEmptyTypes = result.config.dns_disable_svcb_https ? [64, 65] : []
          for (const proxy of proxyPool.snapshot().proxies) {
            if (isLocalEgressProxy(proxy) || !proxy.bound_vm_ids?.length) continue
            const r = await ensureProxyEgress(cfg.paths.project, proxyPool.getProxyByIdWithAuth(proxy.id), {
              dnsUpstream,
              dnsEmptyTypes,
            })
            egress.push({ proxy_id: proxy.id, ok: r.ok, error: r.ok ? null : r.error })
          }
        }
        if (body.ipv6_enabled != null && process.env.KIN_CRS_MOCK !== '1') {
          egress.push(...(await syncIpv6ProxyEgress(cfg.paths.project, proxyPool)))
        }
        return json(res, 200, panel.ok({ ...result.config, egress }))
      }
      // Must stay BELOW /proxies/config: `[^/]+` matches "config" too, and this
      // route shares its method, so ordering alone decides the winner. The
      // negative lookahead makes that dependency explicit rather than positional.
      if (req.method === 'PUT' && /^\/api\/panel\/proxies\/(?!config$)[^/]+$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 64 * 1024)
        // Forward only the keys the caller actually sent — update() reads
        // presence, not value, to tell "leave alone" from "clear".
        const patch = {}
        for (const key of ['host', 'port', 'username', 'password', 'label', 'domain_forward', 'route_mode', 'relay_proxy_id']) {
          if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key]
        }
        if (Object.keys(patch).some((key) => key !== 'label')) {
          const row = proxyPool.snapshot().proxies.find((row) => row.id === id)
          if (patch.route_mode && (openAIProxyInFlight(id) ||
              row?.bound_vm_ids?.some(vmId => getVm(cfg.paths.project, vmId)?.status === 'running')))
            return json(res, 409, { ok: false, error: { code: 'proxy_in_use', message: '请在绑定账号停止后再切换中转节点' } })
          if (!(await browserProxyGuard(row?.bound_vm_ids || [], res))) return true
        }
        const result = await proxyPool.update(id, patch)
        if (result.error === 'relay_in_use')
          return json(res, 409, { ok: false, error: { code: result.error, message: '其他代理正在使用此中转节点，请先解除中转关系' } })
        if (!result.ok) {
          const status = result.error === 'proxy_not_found' ? 404 : 400
          const type = status === 404 ? 'not_found_error' : 'invalid_request_error'
          return json(res, status, { ok: false, error: { type, code: result.error, message: result.message || result.error } })
        }
        // Hostname mode and SOCKS upstream both live inside kin-egress.
        // Domain-forward-only: restart the helper; slots keep the same bridge.
        // Same-id connection change: network name is unchanged so reload would
        // only docker restart — the helper must pick up the new proxy_url or
        // transparent traffic keeps the old exit.
        let egress = null
        if (
          !result.route_changed && (result.domain_forward_changed || result.connection_changed) &&
          egressEnabled() &&
          process.env.KIN_CRS_MOCK !== '1' &&
          (result.proxy.bound_vm_ids || []).length
        ) {
          const restarted = await ensureProxyEgress(cfg.paths.project, proxyPool.getProxyByIdWithAuth(id))
          egress = { ok: !!restarted.ok, error: restarted.ok ? null : restarted.error || 'egress_restart_failed' }
        }
        // A label is display-only; reloading every bound worker for it would
        // pull live slots out of scheduling for nothing.
        if (!result.connection_changed) {
          return json(
            res,
            200,
            panel.ok({
              proxy: result.proxy,
              workers: [],
              egress,
              route_changed: !!result.route_changed,
              core_restarted: !!result.core_restarted,
            }),
          )
        }
        // The pool store is only one of three places the credentials live
        // (pool -> vms/<id>.json -> worker.json). Without this the edit looks
        // like it worked while every bound slot keeps dialing the old proxy.
        const workers = []
        for (const vmId of result.proxy.bound_vm_ids || []) {
          bindVmProxy(cfg.paths.project, vmId, proxyPool.getProxyByIdWithAuth(id))
          if (getVm(cfg.paths.project, vmId)?.browser_environment?.schema === 1)
            await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, vmId, { proxyId: id, refreshGeo: true })
          const vm = getVm(cfg.paths.project, vmId)
          if (!result.route_changed && vm?.status === 'running' && process.env.KIN_CRS_MOCK !== '1') {
            setVmSchedulable(cfg.paths.project, vmId, false, 'proxy_edit_worker_reload')
            const reloaded = await reloadSlotReady(getVm(cfg.paths.project, vmId), cfg.paths.project, {
              routing: ctx.routingConfig,
            })
            if (reloaded.ok) restoreSchedulableIfReady(vmId)
            // A slot that fails to reload does not fail the request: the store
            // is already updated, so report per-slot and let ops retry.
            workers.push({ vm_id: vmId, ok: !!reloaded.ok, error: reloaded.ok ? null : reloaded.error || null })
          } else {
            workers.push({ vm_id: vmId, ok: true, error: null })
          }
        }
        return json(
          res,
          200,
          panel.ok({
            proxy: result.proxy,
            workers,
            egress,
            route_changed: !!result.route_changed,
            core_restarted: !!result.core_restarted,
          }),
        )
      }
      // The one endpoint allowed to return proxy credentials. Mirrors
      // POST /api/panel/api-keys/:id/reveal: POST so it never lands in browser
      // history or a cache, no body, no confirmation step.
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/reveal$/.test(p)) {
        const id = p.split('/')[4]
        // Deliberately not getProxyForVm(): that one filters out disabled and
        // dead rows, which are the ones an operator most needs to read back.
        const full = proxyPool.getProxyByIdWithAuth(id)
        if (!full)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: 'proxy_not_found', message: 'proxy not found' },
          })
        // URI only — no split username/password fields, so there is nothing for
        // a caller to render into the DOM piecemeal.
        return json(res, 200, { ok: true, id: full.id, uri: full.url })
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/probe$/.test(p)) {
        const id = p.split('/')[4]
        const result = await proxyPool.probeById(id)
        if (result.probe?.scope === 'policy') {
          return json(res, 409, {
            ok: false,
            error: {
              code: result.probe.error,
              message: 'IPv6 已关闭，请在设置 → SOCKS5 开启 IPv6 代理出口',
            },
          })
        }
        if (!result.ok)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        return json(res, 200, panel.ok(result))
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/geo$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 8192).catch(() => ({}))
        const geoRow = proxyPool.snapshot().proxies.find((row) => row.id === id)
        if (!(await browserProxyGuard(geoRow?.bound_vm_ids || [], res))) return true
        const result = await proxyPool.detectGeo(id, { force: body?.force !== false })
        if (result.error === 'ipv6_disabled') {
          return json(res, 409, {
            ok: false,
            error: {
              code: result.error,
              message: 'IPv6 已关闭，请在设置 → SOCKS5 开启 IPv6 代理出口',
            },
          })
        }
        if (!result.ok && result.error === 'proxy_not_found') {
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        }
        if (!result.ok) {
          return json(res, 502, {
            ok: false,
            error: {
              type: 'upstream_error',
              code: 'geo_lookup_failed',
              message: String(result.error || 'geo lookup failed').slice(0, 200),
              details: { proxy: result.proxy || null },
            },
          })
        }
        // A slot already bound to this proxy adopts the freshly learned zone.
        const timezones = []
        for (const vmId of result.proxy?.bound_vm_ids || []) {
          const synced = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, vmId, {
            proxyId: id,
            detect: false,
          })
          timezones.push({ vm_id: vmId, applied: synced.applied, timezone: synced.timezone, reason: synced.reason })
        }
        return json(res, 200, panel.ok({ ...result, timezones }))
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/enable$/.test(p)) {
        const id = p.split('/')[4]
        const result = proxyPool.setEnabled(id, true)
        if (!result.ok)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        // re-enable bound VM scheduling if any
        for (const vmId of result.proxy?.bound_vm_ids ||
          (result.proxy?.bound_vm_id ? [result.proxy.bound_vm_id] : [])) {
          const bound = getVm(cfg.paths.project, vmId)
          const reason = String(bound?.schedule_disabled_reason || '')
          if (vmHasSchedulableCredential(bound, cfg.paths.project) && reason !== 'disabled' && reason !== 'stopped') {
            setVmSchedulable(cfg.paths.project, vmId, true, null)
          }
        }
        return json(res, 200, panel.ok(result.proxy))
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/disable$/.test(p)) {
        const id = p.split('/')[4]
        const result = proxyPool.setEnabled(id, false)
        if (result.error === 'relay_in_use')
          return json(res, 409, { ok: false, error: { code: result.error, message: '其他代理正在使用此中转节点，请先解除中转关系' } })
        if (!result.ok)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        return json(res, 200, panel.ok(result.proxy))
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/bind$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 64 * 1024)
        const vmId = body.vm_id
        if (!vmId)
          return json(res, 400, {
            ok: false,
            error: { type: 'invalid_request_error', code: 'missing_field', message: 'vm_id required', param: 'vm_id' },
          })
        if (!(await browserProxyGuard([vmId], res))) return true
        const result = proxyPool.bind(id, vmId)
        if (!result.ok) {
          const message =
            result.error === 'proxy_bind_limit'
              ? `SOCKS5 最多绑定 ${result.max || 5} 台虚拟机`
              : result.error === 'yaml_proxy_host_only'
                ? 'YAML 内核代理仅支持绑定控制面所在机器的槽位'
                : result.error === 'local_proxy_node_mismatch'
                  ? LOCAL_PROXY_MISMATCH_MESSAGE
                  : result.error
          return json(res, 400, {
            ok: false,
            error: { type: 'invalid_request_error', code: result.error, message, details: result },
          })
        }
        bindVmProxy(cfg.paths.project, vmId, proxyPool.getProxyForVm(vmId))
        if (egressEnabled()) {
          await ensureProxyEgress(
            cfg.paths.project,
            proxyPool.getProxyForVm(vmId) || proxyPool.getProxyByIdWithAuth(id),
          )
        }
        let worker = null
        // Runs before the reload so the worker starts with the exit node's zone.
        const timezone = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, vmId, { proxyId: id })
        const vm = getVm(cfg.paths.project, vmId)
        if (vm?.status === 'running' && process.env.KIN_CRS_MOCK !== '1') {
          setVmSchedulable(cfg.paths.project, vmId, false, 'proxy_rebind_worker_reload')
          worker = await reloadSlotReady(getVm(cfg.paths.project, vmId), cfg.paths.project, {
            routing: ctx.routingConfig,
          })
          if (worker.ok) restoreSchedulableIfReady(vmId)
        }
        return json(res, 200, panel.ok({ proxy: result.proxy, worker, timezone }))
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/unbind$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 64 * 1024)
        const vmId = String(body.vm_id || '').trim()
        const snap = proxyPool.snapshot().proxies.find((proxy) => proxy.id === id)
        const targets = vmId
          ? [vmId]
          : snap?.bound_vm_ids?.length
            ? snap.bound_vm_ids
            : snap?.bound_vm_id
              ? [snap.bound_vm_id]
              : []
        if (!(await browserProxyGuard(targets, res))) return true
        const result = proxyPool.unbind(id, vmId || null)
        if (!result.ok)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        for (const unboundId of result.unbound_vm_ids || targets) {
          bindVmProxy(cfg.paths.project, unboundId, null)
          setVmSchedulable(cfg.paths.project, unboundId, false, 'proxy_required')
        }
        if (egressEnabled() && !(result.proxy?.bound_vm_ids || []).length) {
          stopProxyEgress(cfg.paths.project, id)
        }
        return json(res, 200, panel.ok(result.proxy))
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/proxies\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const snap = proxyPool.snapshot().proxies.find((proxy) => proxy.id === id)
        const targets = snap?.bound_vm_ids?.length ? snap.bound_vm_ids : snap?.bound_vm_id ? [snap.bound_vm_id] : []
        if (!(await browserProxyGuard(targets, res))) return true
        const result = proxyPool.remove(id)
        if (result.error === 'relay_in_use')
          return json(res, 409, { ok: false, error: { code: result.error, message: '其他代理正在使用此中转节点，请先解除中转关系' } })
        if (!result.ok)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        for (const unboundId of targets) {
          bindVmProxy(cfg.paths.project, unboundId, null)
          setVmSchedulable(cfg.paths.project, unboundId, false, 'proxy_required')
        }
        if (egressEnabled()) stopProxyEgress(cfg.paths.project, id)
        return json(res, 200, panel.ok(result.removed))
      }
      // Auto-allocate proxy for a VM
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/allocate-proxy$/.test(p)) {
        const vmId = p.split('/')[4]
        if (!(await browserProxyGuard([vmId], res))) return true
        const allocated = proxyPool.allocateForVm(vmId)
        if (!allocated)
          return json(res, 409, {
            ok: false,
            error: { type: 'api_error', code: 'no_free_proxy', message: 'No free SOCKS5 in pool' },
          })
        bindVmProxy(cfg.paths.project, vmId, proxyPool.getProxyForVm(vmId))
        if (egressEnabled()) await ensureProxyEgress(cfg.paths.project, proxyPool.getProxyForVm(vmId))
        let worker = null
        const timezone = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, vmId, {
          proxyId: allocated?.id || null,
        })
        const vm = getVm(cfg.paths.project, vmId)
        if (vm?.status === 'running' && process.env.KIN_CRS_MOCK !== '1') {
          setVmSchedulable(cfg.paths.project, vmId, false, 'proxy_rebind_worker_reload')
          worker = await reloadSlotReady(getVm(cfg.paths.project, vmId), cfg.paths.project, {
            routing: ctx.routingConfig,
          })
          if (worker.ok) restoreSchedulableIfReady(vmId)
        }
        return json(res, 200, panel.ok({ proxy: allocated, worker, timezone }))
      }

      return json(res, 404, {
        ok: false,
        error: { type: 'not_found_error', code: 'not_found', message: 'panel route not found' },
      })
    }

    // ---- intercept rules admin ----
    if (p === '/admin/intercept/rules') {
      if (!requireAuth(req, res)) return
      if (req.method === 'GET') {
        return json(res, 200, { rules: reloadRules() })
      }
      if (req.method === 'PUT') {
        const body = await readBody(req, 256 * 1024)
        const rules = Array.isArray(body) ? body : body.rules
        if (!Array.isArray(rules)) {
          return json(res, 400, { error: { message: 'rules must be array' } })
        }
        fs.writeFileSync(rulesFile(), JSON.stringify(rules, null, 2))
        cfg.intercept.rules = rules
        return json(res, 200, { ok: true, count: rules.length, rules })
      }
      if (req.method === 'DELETE') {
        fs.writeFileSync(rulesFile(), '[]')
        cfg.intercept.rules = []
        return json(res, 200, { ok: true, count: 0, rules: [] })
      }
    }

    if (req.method === 'GET' && p === '/admin/vm/oauth') {
      if (!requireAuth(req, res)) return
      return json(res, 200, await oauthStatusWithWorker())
    }
    if (req.method === 'POST' && p === '/admin/vm/oauth/refresh') {
      if (!requireAuth(req, res)) return
      const body = await readBody(req, 4096).catch(() => ({}))
      const id = String(body.vm_id || getActiveVmId(cfg.paths.project) || '').trim()
      const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
      if (!id || !fs.existsSync(vmPath)) {
        return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
      }
      const data = await refreshWorkerCredentialForVm({
        vmId: id,
        vmPath,
        homeDir: path.join(cfg.paths.project, 'vms', id, 'cli-home'),
        vm: getVm(cfg.paths.project, id),
        force: true,
      })
      return json(res, data.ok ? 200 : 502, data)
    }

    // Claude CLI inference/update was removed; workers are built and deployed separately.
    if (req.method === 'GET' && p === '/admin/vm/claude-code/version') {
      if (!requireAuth(req, res)) return
      return json(res, 410, {
        error: { code: 'claude_cli_removed', message: 'Claude CLI runtime was replaced by the Go slot worker' },
      })
    }
    if (req.method === 'POST' && p === '/admin/vm/claude-code/update') {
      if (!requireAuth(req, res)) return
      return json(res, 410, {
        error: { code: 'claude_cli_removed', message: 'Build and roll out the Go slot worker instead' },
      })
    }

    return false
  }
}

function readTelemetryUploadLog(projectRoot, id) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(String(id || ''))) return []
  try {
    const text = fs.readFileSync(path.join(projectRoot, 'vms', id, 'run', 'telemetry-upload.log'), 'utf8')
    return text.split(/\r?\n/).filter(Boolean).slice(-40)
  } catch {
    return []
  }
}
