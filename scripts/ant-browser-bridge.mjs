import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AntBrowserService } from '../src/lib/browser/ant-browser.mjs'
import { createAntBridgeHandler } from '../src/lib/browser/ant-http.mjs'
import {
  authorizeGateway,
  BrowserProxyTunnels,
  createAntClient,
  readBrowserSnapshot,
} from '../src/lib/browser/ant-host.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const config = JSON.parse(fs.readFileSync(path.join(root, 'bridge-config.json'), 'utf8'))
const snapshotScript = fs.readFileSync(path.join(root, 'scripts/host/browser-snapshot.py'), 'utf8')
const snapshot = (id) => readBrowserSnapshot(snapshotScript, id)
const tunnels = new BrowserProxyTunnels(path.join(root, 'tunnels.json'))
const service = new AntBrowserService({
  gateway: config.namespace,
  snapshot,
  ant: createAntClient(),
  tunnel: (proxy, id) => tunnels.ensure(proxy, id),
})
const server = http.createServer(
  createAntBridgeHandler({
    service,
    origins: config.origins,
    authorize: (token) => authorizeGateway(token, config.gatewayUrl),
  }),
)
server.requestTimeout = 100000
server.headersTimeout = 10000
server.listen(config.port, '127.0.0.1', () => {
  console.log('[ant-bridge] listening', { port: config.port })
  void tunnels.restore(snapshot).catch(() => console.warn('[ant-bridge] tunnel restore failed'))
})
server.on('error', (error) => {
  console.error('[ant-bridge] listener failed', { code: error.code })
  process.exitCode = 1
})
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => {
    tunnels.close()
    server.close()
    setTimeout(() => process.exit(0), 1000).unref()
  })
