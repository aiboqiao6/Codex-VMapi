import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  atomicWriteJson,
  invalidateVmSlotReadCache,
  isValidVmId,
  withVmLock,
} from "../vm/vm-file.mjs";
import {
  assertAccountNetworkAllowed,
  accountNetworkAllowed,
} from "../transport/account-network-hold.mjs";
import {
  claimCodexLogin,
  releaseCodexLogin,
} from "../transport/codex-login-lock.mjs";
import { createCodexLoginRuntime } from "../transport/codex-login-runtime.mjs";
import { clearAccountLoginGuard } from "../admin/account-health-monitor.mjs";

const error = (code, message, status = 409) =>
  Object.assign(new Error(message), { code, status });
const active = (s) => ["starting", "pending", "completing"].includes(s.status);
const digest = (file) => {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
};
const authUrl = (raw) => {
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "auth.openai.com" ||
    url.username ||
    url.password ||
    url.port
  )
    throw error("invalid_login_response", "官方授权地址无效", 502);
  return url;
};

/** Owns bounded, tenant-scoped login ceremonies; OAuth/PKCE and token exchange stay in official Codex. */
export class CodexLoginManager {
  constructor({
    root,
    createRuntime = createCodexLoginRuntime,
    ttlMs = 10 * 60000,
  } = {}) {
    this.root = root;
    this.createRuntime = createRuntime;
    this.ttlMs = ttlMs;
    this.sessions = new Map();
  }

  readAccount(id) {
    if (!isValidVmId(id)) throw error("vm_not_found", "账号不存在", 404);
    let vm;
    try {
      vm = JSON.parse(
        fs.readFileSync(path.join(this.root, "vms", `${id}.json`), "utf8"),
      );
    } catch {
      throw error("vm_not_found", "账号不存在", 404);
    }
    if (
      vm.id !== id ||
      vm.codex_backend !== "official_native" ||
      vm.native_handoff_required !== false ||
      vm.node_id
    )
      throw error(
        "unsupported_login_account",
        "此登录方式需要本机官方 Codex 账号",
        409,
      );
    if (vm.status === "running")
      throw error(
        "native_login_requires_stop",
        "请先停止此账号，再开始授权",
        409,
      );
    return vm;
  }

  public(s) {
    return {
      id: s.id,
      vm_id: s.vmId,
      method: s.method,
      status: s.status,
      expires_at: s.expiresAt,
      ...(s.status === "pending" ? s.display : {}),
      ...(s.message ? { message: s.message } : {}),
    };
  }

  find(vmId, id, owner) {
    const s = this.sessions.get(id);
    if (!s || s.vmId !== vmId || s.owner !== owner)
      throw error("login_not_found", "授权会话不存在或已过期", 404);
    return s;
  }

  async start(vmId, method, owner) {
    if (
      !["browser", "device"].includes(method) ||
      typeof owner !== "string" ||
      !owner
    )
      throw error(
        "invalid_login_method",
        "请选择浏览器 OAuth 或设备码授权",
        400,
      );
    assertAccountNetworkAllowed(this.root, vmId);
    const vm = this.readAccount(vmId);
    for (const [id, s] of this.sessions)
      if (!active(s) && Date.now() > s.expires) this.sessions.delete(id);
    if (this.sessions.size >= 32)
      throw error("login_capacity", "授权会话已满，请稍后重试", 429);
    const home = path.join(this.root, "vms", vmId, "codex-native-home");
    const originalAuth = digest(path.join(home, "auth.json"));
    if (!claimCodexLogin(this.root, vmId))
      throw error("login_in_progress", "此账号已有进行中的授权，请先取消");
    const id = randomUUID(),
      expires = Date.now() + this.ttlMs;
    const s = {
      id,
      vmId,
      owner,
      method,
      status: "starting",
      expires,
      expiresAt: new Date(expires).toISOString(),
      proxy: structuredClone(vm.proxy),
      accountOwner: vm.owner_user_id || null,
      originalAuth,
      home,
      display: {},
    };
    this.sessions.set(id, s);
    s.timer = setTimeout(() => {
      void this.end(s, "expired", "授权已过期，请重新发起");
    }, this.ttlMs);
    s.timer.unref?.();
    try {
      s.runtime = await this.createRuntime({ root: this.root, vm, id });
      if (!active(s)) {
        await s.runtime.stop();
        return this.public(s);
      }
      const rpc = s.runtime.rpc;
      rpc.on("failure", () => {
        if (active(s))
          void this.end(s, "failed", "官方授权进程已退出，请重新发起");
      });
      rpc.on("request", (request) => {
        void rpc.reject?.(request.id).catch(() => {});
      });
      rpc.on("notification", (message) => {
        if (message.method !== "account/login/completed") return;
        if (!s.loginId) s.earlyCompletion = message.params;
        else if (message.params?.loginId === s.loginId)
          void this.complete(s, message.params);
      });
      await rpc.start();
      assertAccountNetworkAllowed(this.root, vmId);
      const response = await rpc.call("account/login/start", {
        type: method === "device" ? "chatgptDeviceCode" : "chatgpt",
        ...(method === "browser" ? { useHostedLoginSuccessPage: true } : {}),
      });
      if (typeof response?.loginId !== "string" || !response.loginId)
        throw error("invalid_login_response", "官方授权响应无效", 502);
      s.loginId = response.loginId;
      if (method === "browser") {
        const url = authUrl(response.authUrl),
          redirect = new URL(url.searchParams.get("redirect_uri"));
        if (
          redirect.protocol !== "http:" ||
          redirect.hostname !== "127.0.0.1" ||
          !["1455", "1457"].includes(redirect.port) ||
          redirect.pathname !== "/auth/callback" ||
          !url.searchParams.get("state")
        )
          throw error("invalid_login_response", "官方回调地址无效", 502);
        s.redirect = redirect;
        s.state = url.searchParams.get("state");
        s.display = { auth_url: url.href };
      } else {
        const url = authUrl(response.verificationUrl);
        if (
          url.pathname !== "/codex/device" ||
          typeof response.userCode !== "string" ||
          !response.userCode ||
          response.userCode.length > 64
        )
          throw error("invalid_login_response", "官方设备码响应无效", 502);
        s.display = {
          verification_url: url.href,
          user_code: response.userCode,
        };
      }
      if (!active(s)) return this.public(s);
      s.status = "pending";
      s.watch = setInterval(() => {
        if (!active(s)) return;
        try {
          const current = this.readAccount(vmId);
          if (
            !accountNetworkAllowed(this.root, vmId) ||
            !isDeepStrictEqual(current.proxy, s.proxy) ||
            (current.owner_user_id || null) !== s.accountOwner ||
            digest(path.join(home, "auth.json")) !== s.originalAuth
          )
            void this.end(
              s,
              "cancelled",
              "账号配置或网络保护已变化，授权已取消",
            );
        } catch {
          void this.end(s, "cancelled", "账号已变化，授权已取消");
        }
      }, 1000);
      s.watch.unref?.();
      if (s.earlyCompletion?.loginId === s.loginId)
        await this.complete(s, s.earlyCompletion);
      return this.public(s);
    } catch (cause) {
      await this.end(
        s,
        "failed",
        "授权未能启动，请检查账号出口或改用另一种授权方式",
      );
      if (cause.code === "account_network_hold") throw cause;
      throw error("codex_login_start_failed", s.message, 502);
    }
  }

  current(vmId, owner) {
    const s = [...this.sessions.values()]
      .reverse()
      .find(
        (s) => s.vmId === vmId && s.owner === owner && s.expires > Date.now(),
      );
    return s ? this.public(s) : null;
  }

  async status(vmId, id, owner) {
    const s = this.find(vmId, id, owner);
    if (active(s) && !accountNetworkAllowed(this.root, vmId))
      await this.end(s, "cancelled", "维护保护已开启，授权已取消");
    return this.public(s);
  }

  async callback(vmId, id, owner, raw) {
    const s = this.find(vmId, id, owner);
    assertAccountNetworkAllowed(this.root, vmId);
    if (s.status !== "pending" || s.method !== "browser")
      throw error("login_not_pending", "浏览器授权未在等待回调");
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw error(
        "invalid_login_callback",
        "请粘贴完整的官方本地回调地址",
        400,
      );
    }
    if (
      typeof raw !== "string" ||
      raw.length > 16384 ||
      url.origin !== s.redirect.origin ||
      url.pathname !== s.redirect.pathname ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.get("state") !== s.state ||
      url.searchParams.getAll("code").length !== 1 ||
      !url.searchParams.get("code")
    )
      throw error(
        "invalid_login_callback",
        "回调地址与本次授权不匹配，请重新复制地址",
        400,
      );
    if (s.callbackPending)
      throw error("login_callback_pending", "回调正在处理，请稍候");
    s.callbackPending = true;
    try {
      await s.runtime.callback(url.href);
    } catch {
      if (!["completing", "completed"].includes(s.status))
        throw error(
          "login_callback_failed",
          "官方客户端未接受回调，请检查授权状态后重试",
          502,
        );
    } finally {
      s.callbackPending = false;
    }
    return this.public(s);
  }

  async complete(s, params) {
    if (s.status !== "pending") return;
    if (!params.success)
      return this.end(
        s,
        "failed",
        "官方授权未完成，请重新发起；设备码方式可能需要先在账号设置中启用",
      );
    s.status = "completing";
    try {
      await withVmLock(
        path.join(this.root, "vms", `${s.vmId}.json`),
        async () => {
          assertAccountNetworkAllowed(this.root, s.vmId);
          const vm = this.readAccount(s.vmId);
          if (
            !active(s) ||
            !isDeepStrictEqual(vm.proxy, s.proxy) ||
            (vm.owner_user_id || null) !== s.accountOwner ||
            digest(path.join(s.home, "auth.json")) !== s.originalAuth
          )
            throw error("login_account_changed", "账号已变化，未覆盖现有凭据");
          const stat = fs.lstatSync(s.runtime.authFile);
          if (!stat.isFile() || stat.size > 65536)
            throw new Error("invalid credentials file");
          const auth = JSON.parse(fs.readFileSync(s.runtime.authFile, "utf8"));
          if (
            !["access_token", "refresh_token", "id_token"].every(
              (k) => typeof auth.tokens?.[k] === "string" && auth.tokens[k],
            )
          )
            throw new Error("incomplete credentials");
          fs.mkdirSync(s.home, { recursive: true, mode: 0o700 });
          atomicWriteJson(path.join(s.home, "auth.json"), auth, {
            mode: 0o600,
          });
          if (
            vm.browser_environment?.schema === 1 &&
            process.getuid?.() === 0
          ) {
            const { nativeAccountUid } =
              await import("../vm/codex-account-container.mjs");
            const { uid, gid } = nativeAccountUid(vm);
            fs.chownSync(path.join(s.home, "auth.json"), uid, gid);
          }
          invalidateVmSlotReadCache(this.root, s.vmId);
        },
      );
      await this.end(
        s,
        "completed",
        "授权成功，凭据已保存；可关闭浏览器并启动账号",
      );
      clearAccountLoginGuard(this.root, s.vmId);
    } catch {
      await this.end(
        s,
        "failed",
        "账号状态已变化或凭据保存失败，未覆盖现有登录",
      );
    }
  }

  async end(s, status, message) {
    if (!active(s)) return;
    s.status = status;
    s.message = message;
    s.display = {};
    s.state = null;
    clearTimeout(s.timer);
    clearInterval(s.watch);
    try {
      await s.runtime?.stop();
    } catch {
      console.warn("[codex-login] cleanup failed", { vm_id: s.vmId });
    } finally {
      releaseCodexLogin(this.root, s.vmId);
    }
  }

  async cancel(vmId, id, owner) {
    const s = this.find(vmId, id, owner);
    await this.end(s, "cancelled", "授权已取消，原凭据保持不变");
    return this.public(s);
  }

  async close() {
    await Promise.allSettled(
      [...this.sessions.values()]
        .filter(active)
        .map((s) => this.end(s, "cancelled", "服务停止，授权已取消")),
    );
  }
}

const managers = new Map();
export function codexLoginManager(root) {
  if (!managers.has(root)) managers.set(root, new CodexLoginManager({ root }));
  return managers.get(root);
}
export async function closeCodexLogins() {
  await Promise.allSettled(
    [...managers.values()].map((manager) => manager.close()),
  );
}
