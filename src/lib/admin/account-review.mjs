import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWriteJson, isValidVmId } from '../vm/vm-file.mjs'
import { getVm, patchVmRecord } from '../vm/vm-registry.mjs'
import { accountHealthOf, clearEmergencyAccountGuard, normalizeAccountTesting } from '../pool/account-health-policy.mjs'
import { clearResidentProtection } from '../pool/resident-account-policy.mjs'

const fail = (status, message) => Object.assign(new Error(message), { status })
const reviewPath = (root, id) => {
  if (typeof id !== 'string' || !isValidVmId(id)) throw fail(400, '账号 ID 无效')
  return path.join(root, 'vms', id, 'account-review.json')
}

/** One durable result per account. Output is never included in list responses or native notifications. */
export function saveAccountReview(root, id, review) {
  const file = reviewPath(root, id)
  if (typeof review?.text !== 'string' || !review.text.trim() || Buffer.byteLength(review.text) > 2 * 1024 * 1024)
    throw fail(400, '鹈鹕输出为空或超过 2 MiB')
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  atomicWriteJson(file, review, { mode: 0o600 })
}

export function readAccountReview(root, id) {
  const file = reviewPath(root, id)
  const vm = getVm(root, id)
  const state = accountHealthOf(vm)
  if (state?.status !== 'review_required' || !state.review_id) throw fail(409, '当前没有待人工评审的结果')
  let review
  try {
    review = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') throw fail(404, '评审结果文件不存在，请重新测试')
    throw error
  }
  if (review.id !== state.review_id) throw fail(409, '评审结果已更新，请刷新')
  return review
}

export function nextDegradedTestAt(config, now) {
  return new Date(now + normalizeAccountTesting(config).retest_interval_hours * 3600_000).toISOString()
}

/** Synchronous compare-and-write: an old browser cannot clear a newer login/test guard. */
export function submitAccountReview(root, id, body, { config = {}, now = Date.now(), reviewer = 'admin' } = {}) {
  if (
    !body ||
    typeof body !== 'object' ||
    !['healthy', 'degraded'].includes(body.verdict) ||
    typeof body.review_id !== 'string' ||
    (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 1000))
  )
    throw fail(400, '人工评审参数无效')
  const review = readAccountReview(root, id)
  if (body.review_id !== review.id) throw fail(409, '评审结果已更新，请刷新后重新评审')
  const previous = accountHealthOf(getVm(root, id))
  const degraded = body.verdict === 'degraded'
  const state = {
    ...previous,
    status: body.verdict,
    reason: body.reason?.trim() || (degraded ? '人工评审：降智，暂停调度' : '人工评审：正常'),
    revision: randomUUID(),
    reviewed_at: new Date(now).toISOString(),
    reviewed_by: reviewer,
    review_method: 'manual',
    confidence: null,
    review_id: null,
    updated_at: new Date(now).toISOString(),
    next_test_at: degraded
      ? nextDegradedTestAt(config, now)
      : null,
  }
  patchVmRecord(root, id, (vm) => {
    vm.account_health = state
    if (degraded) vm.resident_protection = clearResidentProtection(vm.resident_protection, now)
  })
  clearEmergencyAccountGuard(id)
  return state
}
