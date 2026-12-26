import dns from 'node:dns/promises'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const exec = promisify(execFile)
const fail = () => Object.assign(new Error('容器网络隔离未就绪，拒绝启动浏览器和 Codex'), { status: 503, code: 'browser_network_not_ready' })
export function browserNetworkName(namespace, family = 6) {
  if (typeof namespace !== 'string' || !/^[a-z][a-z0-9-]{2,30}$/.test(namespace)) throw fail()
  if (![4, 6].includes(family)) throw fail()
  return 'vm2api-browser-' + crypto.createHash('sha256').update(namespace).digest('hex').slice(0, 16) + '-v' + family
}
/** One address family per proxy network; never changes the default bridge or daemon. */
export async function ensureBrowserNetwork(namespace, { run = exec, family = 6 } = {}) {
  const name = browserNetworkName(namespace, family)
  async function inspect() {
    const {stdout} = await run('docker', ['network', 'inspect', name], {timeout:10000})
    const value = JSON.parse(stdout)[0]
    const gateways = value?.IPAM?.Config?.map(item => item.Gateway) || []
    if (value?.Name !== name || value.Driver !== 'bridge' || value.EnableIPv6 !== (family === 6) ||
        value.Labels?.['vm2api.deployment'] !== namespace || value.Labels?.['vm2api.browser-network'] !== '1' ||
        !gateways.some(ip => net.isIP(ip) === family) || gateways.some(ip => net.isIP(ip) === (family === 6 ? 4 : 6))) throw fail()
    return value
  }
  try { return await inspect() }
  catch (cause) { if (!/No such network|network .+ not found/i.test(String(cause.stderr))) throw cause }
  try {
    await run('docker', ['network', 'create', ...(family === 6 ? ['--ipv6', '--ipv4=false'] : ['--ipv6=false']), '--label', 'vm2api.deployment=' + namespace,
      '--label', 'vm2api.browser-network=1', name], {timeout:30000})
  } catch (cause) {
    // Another account may have created this exact network concurrently. Still validate ownership.
    if (!/already exists/i.test(String(cause.stderr))) throw fail()
  }
  return inspect()
}
/** Host resolves only the upstream proxy. All destination names remain in SOCKS5h/CONNECT. */
export async function pinProxyEndpoint(value, { lookup = dns.lookup, hostGateway = null } = {}) {
  const url = new URL(value)
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)) throw fail()
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  if (!hostname || url.pathname !== '/' && url.pathname !== '' || url.search || url.hash) throw fail()
  // A TLS upstream needs its hostname for certificate/SNI validation. Managed proxy rows are SOCKS5/HTTP.
  if (url.protocol === 'https:' && !net.isIP(hostname)) throw Object.assign(fail(), { message: '请使用 SOCKS5 或 HTTP CONNECT 代理以启用固定地址隔离' })
  const isHost = ['127.0.0.1', '::1', 'localhost', 'host.docker.internal'].includes(hostname)
  const localAddress = ['localhost','host.docker.internal'].includes(hostname) ? '127.0.0.1' : hostname
  const resolved = hostGateway && isHost ? { address: hostGateway, family: net.isIP(hostGateway) } : net.isIP(localAddress) ? { address: localAddress, family: net.isIP(localAddress) } : await lookup(hostname)
  const family = net.isIP(resolved.address), port = Number(url.port || (url.protocol === 'https:' ? 443 : url.protocol.startsWith('socks') ? 1080 : 80))
  if (![4, 6].includes(family) || !Number.isInteger(port) || port < 1 || port > 65535 || port === 53) throw fail()
  url.hostname = family === 6 ? '[' + resolved.address + ']' : resolved.address
  if (url.protocol.startsWith('socks')) url.protocol = 'socks5h:'
  return { url: url.href.replace(/\/$/, ''), address: resolved.address, family, port }
}
export function firewallCommands(pid, endpoint) {
  if (!Number.isSafeInteger(pid) || pid < 2 || ![4,6].includes(net.isIP(endpoint?.address)) ||
    endpoint.family !== net.isIP(endpoint.address) || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 || endpoint.port === 53) throw fail()
  const commands = []
  for (const family of [4, 6]) {
    const binary = family === 4 ? 'iptables' : 'ip6tables'
    const prefix = ['nsenter', '--target', String(pid), '--net', '--', binary, '-w', '5']
    const chain = 'VM2API_BROWSER'
    commands.push([...prefix, '-N', chain])
    // DNS is prohibited even on Docker's embedded resolver, before loopback allowances.
    for (const protocol of ['tcp', 'udp'])
      commands.push([...prefix, '-A', chain, '-p', protocol, '--dport', '53', '-j', 'REJECT'])
    // Docker can DNAT its embedded resolver to a high port before filter/OUTPUT.
    if (family === 4) commands.push([...prefix, '-A', chain, '-d', '127.0.0.11/32', '-j', 'REJECT'])
    commands.push([...prefix, '-A', chain, '-o', 'lo', '-j', 'ACCEPT'])
    if (family === 6 && endpoint.family === 6) {
      // IPv6 TCP requires link-local neighbor discovery; no arbitrary ICMPv6 or UDP.
      for (const type of ['135', '136'])
        commands.push([...prefix, '-A', chain, '-p', 'ipv6-icmp', '--icmpv6-type', type,
          '-m', 'hl', '--hl-eq', '255', '-j', 'ACCEPT'])
    }
    if (family === endpoint.family)
      commands.push([...prefix, '-A', chain, '-p', 'tcp', '-d', endpoint.address, '--dport', String(endpoint.port), '-j', 'ACCEPT'])
    commands.push([...prefix, '-A', chain, '-j', 'REJECT'])
    commands.push([...prefix, '-I', 'OUTPUT', '1', '-j', chain])
  }
  return commands
}
/** Only a freshly inspected owned account netns; never the host namespace or a legacy container. */
export async function installBrowserNetworkFence(root, vm, info, endpoint, { run = exec, challenge, readlink = fs.readlinkSync } = {}) {
  const { pid, namespace } = fenceNamespace(vm, info, challenge, readlink)
  const commands = firewallCommands(pid, endpoint)
  // On a retry, remove only our jump/chain, in this exact account namespace.
  for (const binary of ['iptables', 'ip6tables']) {
    for (const args of [['-D', 'OUTPUT', '-j', 'VM2API_BROWSER'], ['-F', 'VM2API_BROWSER'], ['-X', 'VM2API_BROWSER']]) {
      try { await run('nsenter', ['--target', String(pid), '--net', '--', binary, '-w', '5', ...args], { timeout: 10000 }) }
      catch (e) { if (!/No chain|Bad rule|does not exist|No such file/i.test(String(e.stderr))) throw fail() }
    }
  }
  try {
    for (const command of commands)
      await run(command[0], command.slice(1), { timeout: 10000 })
  } catch {
    console.warn('[docker-browser] egress fence failed', { vm_id: vm.id })
    throw fail()
  }
  const marker = path.join(root, 'vms', vm.id, 'run/browser-network-ready.json')
  fs.writeFileSync(marker, JSON.stringify({ challenge, namespace, policy: 2 }), { mode: 0o644 })
  fs.chmodSync(marker, 0o644)
  return { ok: true }
}

function fenceNamespace(vm, info, challenge, readlink) {
  if (vm.browser_environment?.network_policy !== 2 || info.Id !== vm.browser_environment.container_id ||
      info.Config?.Labels?.['vm2api.browser'] !== '1' || info.Config?.Labels?.['vm2api.account'] !== vm.id ||
      !info.State?.Running || !/^[a-f0-9]{64}$/.test(challenge || '')) throw fail()
  const pid = info.State.Pid
  let namespace
  try {
    namespace = readlink('/proc/' + pid + '/ns/net')
    if (namespace === readlink('/proc/self/ns/net')) throw fail()
  } catch { throw fail() }
  return { pid, namespace }
}

/** Confirm the live rules on reuse without flushing a chain or interrupting TCP. */
export async function verifyBrowserNetworkFence(vm, info, endpoint, { run = exec, challenge, readlink = fs.readlinkSync } = {}) {
  const { pid, namespace } = fenceNamespace(vm, info, challenge, readlink)
  const commands = firewallCommands(pid, endpoint)
  try {
    for (const binary of ['iptables', 'ip6tables']) {
      const prefix = ['--target', String(pid), '--net', '--', binary, '-w', '5']
      const { stdout } = await run('nsenter', [...prefix, '-S'], { timeout: 10000 })
      const lines = stdout.trim().split('\n')
      if (lines.find(line => line.startsWith('-A OUTPUT ')) !== '-A OUTPUT -j VM2API_BROWSER') throw fail()
      const chain = lines.filter(line => line.startsWith('-A VM2API_BROWSER '))
      const expected = commands.filter(c => c.includes(binary) && c.includes('-A'))
      if (chain.length !== expected.length || !chain.at(-1).startsWith('-A VM2API_BROWSER -j REJECT') ||
          !chain[0].includes('--dport 53 -j REJECT') || !chain[1].includes('--dport 53 -j REJECT') ||
          (binary === 'iptables' && !chain[2].includes('127.0.0.11/32 -j REJECT'))) throw fail()
      for (const rule of expected)
        await run('nsenter', [...prefix, '-C', ...rule.slice(rule.indexOf('-A') + 1)], { timeout: 10000 })
    }
    if (readlink('/proc/' + pid + '/ns/net') !== namespace) throw fail()
  } catch { throw fail() }
  return { ok: true }
}
