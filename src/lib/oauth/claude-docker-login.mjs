import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getVm, patchVmRecord } from "../vm/vm-registry.mjs";
import { withVmLock, isValidVmId } from "../vm/vm-file.mjs";
import {
  assertProxyEnvironment,
  proxyBindingHash,
} from "../browser/proxy-environment.mjs";
import {
  prepareBrowserEnvironment,
  inspectBrowserContainer,
  browserControl,
} from "../browser/docker-browser.mjs";
import { accountNetworkAllowed } from "../transport/account-network-hold.mjs";
import {
  claimCodexLogin,
  releaseCodexLogin,
} from "../transport/codex-login-lock.mjs";
import {
  writeWorkerCredentialFile,
  persistOauthToVm,
  ensureOfficialCredentialLink,
} from "./oauth-credentials.mjs";
import {
  nativeAccountUid,
  prepareAccountDirectories,
} from "../vm/codex-account-container.mjs";
import { parseCredentialEdit } from "./sub2api-account.mjs";
import { clearAccountLoginGuard } from "../admin/account-health-monitor.mjs";
import {
  startClaudeAuthLoginSession,
  readAuthLoginSession,
  stopClaudeAuthLoginSession,
  completeClaudeAuthLogin,
  officialLoginCredentialToOauth,
} from "./claude-auth-login.mjs";

const fail = (code, message, status = 409) =>
  Object.assign(new Error(message), { code, status });
const active = (s) => ["starting", "pending", "completing"].includes(s.status);
const managers = new Map();

/** Claude owns PKCE and token exchange inside the account's fenced Docker environment. */
export class ClaudeDockerLoginManager {
  constructor(root, ops = {}) {
    this.root = root;
    this.ops = ops;
    this.sessions = new Map();
  }
  account(id) {
    const vm = isValidVmId(id) && getVm(this.root, id);
    if (
      !vm ||
      vm.claude_backend !== "original_cli" ||
      vm.browser_environment?.schema !== 1 ||
      vm.node_id
    )
      throw fail(
        "unsupported_login_account",
        "需要新建的本机 Claude Docker 环境",
        404,
      );
    if (vm.status === "running")
      throw fail("login_requires_stop", "请先停止账号推理，再登录");
    if (!accountNetworkAllowed(this.root, id))
      throw fail("account_network_hold", "账号网络保护已开启");
    assertProxyEnvironment(vm);
    return vm;
  }
  view(s) {
    return {
      id: s.id,
      vm_id: s.vmId,
      method: "browser",
      status: s.status,
      expires_at: s.expiresAt,
      ...(active(s) ? { auth_url: s.authUrl } : {}),
      ...(s.message ? { message: s.message } : {}),
    };
  }
  current(vmId, owner) {
    const s = [...this.sessions.values()]
      .reverse()
      .find((v) => v.vmId === vmId && v.owner === owner);
    return s ? this.view(s) : null;
  }
  find(vmId, id, owner) {
    const s = this.sessions.get(id);
    if (!s || s.vmId !== vmId || s.owner !== owner)
      throw fail("login_not_found", "授权会话不存在或已过期", 404);
    return s;
  }
  async start(vmId, method, owner) {
    if (method !== "browser" || typeof owner !== "string" || !owner)
      throw fail("invalid_login_method", "Claude 使用浏览器授权", 400);
    const vm = this.account(vmId);
    // A login_required account deliberately keeps its old credential metadata so
    // the panel can identify the account. Allow the reauthorization ceremony to
    // replace that credential; ordinary accounts still require an empty slot.
    const reauthorize = vm.account_health?.status === "login_required";
    if (!reauthorize && (vm.has_token || vm.claude?.has_access))
      throw fail("credential_exists", "账号已有凭据，请使用新建空账号登录");
    for (const [id, s] of this.sessions)
      if (!active(s) && Date.now() > s.expires) this.sessions.delete(id);
    if (this.sessions.size >= 32)
      throw fail("login_capacity", "授权会话已满", 429);
    if (!claimCodexLogin(this.root, vmId))
      throw fail("login_in_progress", "此账号已有进行中的授权");
    const s = {
      id: randomUUID(),
      vmId,
      owner,
      status: "starting",
      proxy: proxyBindingHash(vm.proxy),
      accountOwner: vm.owner_user_id,
      expires: Date.now() + 30 * 60000,
    };
    s.expiresAt = new Date(s.expires).toISOString();
    this.sessions.set(s.id, s);
    try {
      await (this.ops.prepare || prepareBrowserEnvironment)(this.root, vm);
      const info = await (this.ops.inspect || inspectBrowserContainer)(
        this.root,
        getVm(this.root, vmId) || vm,
      );
      if (!info.State?.Running)
        throw fail("environment_not_ready", "请先准备 Docker 环境");
      await prepareAccountDirectories(this.root, vm);
      const home = path.join(this.root, "vms", vmId, "cli-home");
      fs.mkdirSync(path.join(home, ".cache/tmp"), { recursive: true });
      ensureOfficialCredentialLink(home, {
        ...nativeAccountUid(vm),
        create: true,
      });
      await prepareAccountDirectories(this.root, vm);
      if (!active(s) || s.ended) throw fail("login_cancelled", "授权已取消");
      const login = await (this.ops.start || startClaudeAuthLoginSession)({
        projectRoot: this.root,
        vm: getVm(this.root, vmId) || vm,
      });
      if (!active(s) || s.ended) {
        await (this.ops.stop || stopClaudeAuthLoginSession)(this.root, vmId);
        throw fail("login_cancelled", "授权已取消");
      }
      const url = new URL(login.auth_url);
      if (
        url.protocol !== "https:" ||
        url.hostname !== "claude.com" ||
        url.pathname !== "/cai/oauth/authorize" ||
        url.username ||
        url.password ||
        url.port
      )
        throw fail("invalid_login_response", "官方授权链接无效", 502);
      s.authUrl = url.href;
      s.loginId = login.session_id;
      s.status = "pending";
      s.timer = setInterval(() => {
        void this.refresh(s).catch(() =>
          this.end(s, "failed", "授权状态读取失败，请重试"),
        );
      }, 1500);
      s.timer.unref?.();
      return this.view(s);
    } catch (e) {
      await this.end(s, "failed", "Claude 登录启动失败");
      throw e;
    }
  }
  async check(s) {
    if (!active(s) || s.ended || Date.now() > s.expires)
      throw fail("login_expired", "授权已结束或过期，请重新生成");
    const vm = this.account(s.vmId);
    if (
      proxyBindingHash(vm.proxy) !== s.proxy ||
      vm.owner_user_id !== s.accountOwner
    )
      throw fail("login_environment_changed", "账号或代理已变化，请重新授权");
    return vm;
  }
  async importCredential(vmId, document) {
    this.account(vmId);
    if (!document || typeof document !== "object" || Array.isArray(document))
      throw fail("invalid_credential", "Claude 凭据必须是 JSON 对象", 400);
    const credential = document.claudeAiOauth
      ? officialLoginCredentialToOauth(document)
      : parseCredentialEdit(document);
    if (
      !credential ||
      typeof credential.access_token !== "string" ||
      !credential.access_token.trim() ||
      credential.access_token.length > 16384 ||
      /[\x00-\x20\x7f]/.test(credential.access_token)
    )
      throw fail("invalid_credential", "Claude 凭据缺少有效 access token", 400);
    if (
      credential.refresh_token != null &&
      (typeof credential.refresh_token !== "string" ||
        credential.refresh_token.length > 16384 ||
        /[\x00-\x20\x7f]/.test(credential.refresh_token))
    )
      throw fail("invalid_credential", "Claude refresh token 无效", 400);
    if (!claimCodexLogin(this.root, vmId))
      throw fail("login_in_progress", "此账号正在授权");
    try {
      await withVmLock(
        path.join(this.root, "vms", vmId + ".json"),
        async () => {
          const vm = this.account(vmId);
          await prepareAccountDirectories(this.root, vm);
          const home = path.join(this.root, "vms", vmId, "cli-home");
          writeWorkerCredentialFile(home, credential);
          ensureOfficialCredentialLink(home, nativeAccountUid(vm));
          persistOauthToVm(
            path.join(this.root, "vms", vmId + ".json"),
            credential,
            { acceptLiveGrant: true },
          );
          patchVmRecord(this.root, vmId, {
            status: vm.status,
            schedulable: false,
            schedule_disabled_reason: "stopped",
          });
        },
      );
    } finally {
      releaseCodexLogin(this.root, vmId);
    }
    return { vm_id: vmId, imported: true };
  }
  async refresh(s) {
    if (!active(s) || s.busy) return;
    if (Date.now() > s.expires) return this.end(s, "expired", "授权已过期");
    s.busy = true;
    try {
      await this.check(s);
      const state = (this.ops.read || readAuthLoginSession)(this.root, s.vmId);
      if (state?.session_id !== s.loginId) return;
      if (state.status === "login_ready") {
        const credential = officialLoginCredentialToOauth(
          JSON.parse(
            fs.readFileSync(
              path.join(
                this.root,
                "vms",
                s.vmId,
                "run/auth-login/credential.json",
              ),
            ),
          ),
        );
        await this.commit(s, credential);
      } else if (
        state.error ||
        state.expired ||
        (!state.alive && state.status !== "starting")
      )
        await this.end(s, "failed", "官方登录未完成，请重新授权");
    } finally {
      s.busy = false;
    }
  }
  async commit(s, credential) {
    await withVmLock(
      path.join(this.root, "vms", s.vmId + ".json"),
      async () => {
        const vm = await this.check(s);
        const home = path.join(this.root, "vms", s.vmId, "cli-home");
        writeWorkerCredentialFile(home, credential);
        ensureOfficialCredentialLink(
          home,
          nativeAccountUid(getVm(this.root, s.vmId)),
        );
        persistOauthToVm(
          path.join(this.root, "vms", s.vmId + ".json"),
          credential,
          { acceptLiveGrant: true },
        );
        patchVmRecord(this.root, s.vmId, {
          status: vm.status,
          schedulable: false,
          schedule_disabled_reason: "stopped",
        });
      },
    );
    await this.end(s, "completed", "Claude 官方登录完成");
    clearAccountLoginGuard(this.root, s.vmId);
    try {
      await (this.ops.browser || browserControl)(
        this.root,
        getVm(this.root, s.vmId),
        "close",
      );
    } catch {}
  }
  async status(vmId, id, owner) {
    const s = this.find(vmId, id, owner);
    await this.refresh(s);
    return this.view(s);
  }
  async callback(vmId, id, owner, code) {
    const s = this.find(vmId, id, owner);
    if (s.status !== "pending" || s.busy)
      throw fail("login_not_pending", "授权正在处理或已结束");
    if (typeof code !== "string" || !code.trim() || code.length > 8192)
      throw fail("code_required", "请粘贴完整授权码", 400);
    await this.check(s);
    s.busy = true;
    s.status = "completing";
    try {
      await this.commit(
        s,
        await (this.ops.complete || completeClaudeAuthLogin)({
          projectRoot: this.root,
          vmId,
          sessionId: s.loginId,
          code,
        }),
      );
    } catch (e) {
      await this.end(s, "failed", "Claude 官方授权失败，请重试");
      throw e;
    } finally {
      s.busy = false;
    }
    return this.view(s);
  }
  async end(s, status, message) {
    if (s.ended) return;
    s.ended = true;
    clearInterval(s.timer);
    s.status = status;
    s.message = message;
    try {
      await (this.ops.stop || stopClaudeAuthLoginSession)(this.root, s.vmId);
    } finally {
      releaseCodexLogin(this.root, s.vmId);
    }
  }
  async cancel(vmId, id, owner) {
    const s = this.find(vmId, id, owner);
    if (active(s)) await this.end(s, "cancelled", "授权已取消");
    return this.view(s);
  }
  async close() {
    await Promise.all(
      [...this.sessions.values()]
        .filter(active)
        .map((s) => this.end(s, "cancelled", "授权已取消")),
    );
  }
}
export function claudeLoginManager(root) {
  if (!managers.has(root))
    managers.set(root, new ClaudeDockerLoginManager(root));
  return managers.get(root);
}
export async function closeClaudeLogins() {
  await Promise.all([...managers.values()].map((m) => m.close()));
}
export async function handleClaudeLoginRoute(
  req,
  res,
  url,
  { root, owner, readBody, json, accountQuota },
) {
  const match = url.pathname.match(
    /^\/api\/panel\/vms\/([^/]+)\/oauth\/login\/(start|status|callback|cancel)$/,
  );
  if (!match) return false;
  const [, vmId, action] = match;
  if (req.method !== (action === "status" ? "GET" : "POST"))
    return json(res, 405, {
      ok: false,
      error: { code: "method_not_allowed", message: "请求方法不支持" },
    });
  try {
    const manager = claudeLoginManager(root),
      body = action === "status" ? {} : await readBody(req, 20 * 1024);
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw fail("invalid_request", "请求必须为对象", 400);
    const id = action === "status" ? url.searchParams.get("id") : body.id;
    const result =
      action === "start"
        ? await manager.start(vmId, body.method, owner)
        : action === "callback"
          ? await manager.callback(vmId, id, owner, body.code)
          : action === "cancel"
            ? await manager.cancel(vmId, id, owner)
            : await manager.status(vmId, id, owner);
    const vm = getVm(root, vmId);
    if (result.status === "completed") {
      clearAccountLoginGuard(root, vmId);
      accountQuota?.rebindToVm?.(vm.claude?.account_uuid || vmId, vmId, {
        email: vm.claude?.email || null,
      });
    }
    return json(res, 200, { ok: true, data: result });
  } catch (e) {
    return json(res, e.status || 502, {
      ok: false,
      error: {
        code: e.code || "claude_login_failed",
        message: e.status ? e.message : "Claude 授权失败，请重试",
      },
    });
  }
}
