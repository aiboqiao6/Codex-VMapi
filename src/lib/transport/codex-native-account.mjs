import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { getVm } from '../vm/vm-registry.mjs'
import { hostProxyUrlForVm } from '../vm/slot-host.mjs'
import { codexKernelPaths } from './codex-kernel-client.mjs'
import { ensureCodexKernel, writeCodexKernelConfig } from './codex-kernel-supervisor.mjs'
import { usesOfficialNativeCodex } from './codex-native-mode.mjs'
import { readRoutingConfigFile } from '../core/config.mjs'
import { hostDeploymentStandby } from '../core/host-deployment.mjs'
import { assertAccountNetworkAllowed } from './account-network-hold.mjs'

/** Authenticated local RPC. No OpenAI token or upstream request is handled in Node. */
export async function callNativeAccount({ projectRoot, vmId, operation, signal, ...params }) {
  if (operation === 'auxiliary') throw Object.assign(new Error('官方 app-server 不提供直连搜索和 Images API，请使用官方回合工具'), {
    code: 'unsupported_official_client_endpoint', status: 501,
  })
  if (!['quota_read', 'credits_consume', 'auth_refresh', 'models_read'].includes(operation))
    throw Object.assign(new Error('未知账号操作'), { code: 'invalid_account_operation', status: 400 })
  assertAccountNetworkAllowed(projectRoot, vmId)
  const vm = getVm(projectRoot, vmId)
  if (!usesOfficialNativeCodex(vm))
    throw Object.assign(new Error('Account is not using official native Codex'), { code: 'not_native' })
  if (hostDeploymentStandby(projectRoot) || vm.native_handoff_required !== false)
    throw Object.assign(new Error('Account migration is in standby; source handoff is required'), { code: 'deployment_standby', status: 503 })
  const exec = { projectRoot, vmId, vm, homeDir: path.join(projectRoot, 'vms', vmId, 'cli-home') }
  writeCodexKernelConfig(projectRoot, vm, { proxyUrl: hostProxyUrlForVm(vm), proxyRequired: true,
    routing: readRoutingConfigFile(projectRoot) })
  const ready = await ensureCodexKernel(exec, { timeoutMs: 30000 })
  if (!ready.ok)
    throw Object.assign(new Error('Official native Codex client is unavailable'), { code: ready.reason, status: 503 })
  const paths = codexKernelPaths(exec)
  const token = fs.readFileSync(paths.tokenPath, 'utf8').trim()
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath: paths.socketPath,
        path: '/internal/v1/codex/account',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-kin-internal-token': token },
        timeout: 45000,
        signal,
      },
      (response) => {
        const chunks = []
        let size = 0
        response.on('data', (chunk) => {
          size += chunk.length
          if (size > 4 * 1024 * 1024)
            request.destroy(new Error('Native client response too large'))
          else chunks.push(chunk)
        })
        response.on('error', reject)
        response.on('end', () => {
          let body
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            reject(new Error('Invalid native account response'))
            return
          }
          if (response.statusCode !== 200 || body.ok !== true)
            reject(
              Object.assign(new Error(body.error?.message || 'Native account operation failed'), {
                code: body.error?.code,
                status: response.statusCode,
                failure_kind: body.error?.failure_kind,
                refresh_reason: body.error?.refresh_reason,
                upstream_status: body.error?.upstream_status,
              }),
            )
          else resolve(body.data)
        })
      },
    )
    request.on('timeout', () =>
      request.destroy(
        Object.assign(new Error('Native account request timed out'), { code: 'native_timeout', status: 504 }),
      ),
    )
    request.on('error', reject)
    request.end(JSON.stringify({ operation, ...params }))
  })
}
