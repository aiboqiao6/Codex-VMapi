import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { installHttpClientErrorHandler } from '../../src/lib/transport/http-client-error.mjs'

function fixture() {
  const server = new EventEmitter(), logs = []
  installHttpClientErrorHandler(server, { log: value => logs.push(JSON.parse(value)) })
  const socket = { writable: true, destroyed: false, output: '',
    destroy() { this.destroyed = true }, end(value) { this.output += value } }
  return { server, socket, logs }
}

test('an early client EOF closes the connection without reporting a gateway fault', () => {
  const f = fixture()
  f.server.emit('clientError', { code: 'HPE_INVALID_EOF_STATE', message: 'Parse Error' }, f.socket)
  assert.equal(f.socket.destroyed, true)
  assert.equal(f.socket.output, '')
  assert.equal(f.logs.length, 0)
})

test('a malformed pipelined request never writes an HTTP error inside an active SSE body', () => {
  const f = fixture(), response = new EventEmitter()
  f.server.emit('request', { socket: f.socket }, response)
  f.server.emit('clientError', { code: 'HPE_INVALID_METHOD' }, f.socket)
  assert.equal(f.socket.destroyed, true)
  assert.equal(f.socket.output, '')
  assert.equal(f.logs[0].code, 'HPE_INVALID_METHOD')
})

test('invalid headers on an idle connection get one 431 response with an exact content length', () => {
  const f = fixture()
  f.server.emit('clientError', { code: 'HPE_HEADER_OVERFLOW' }, f.socket)
  f.server.emit('clientError', { code: 'HPE_HEADER_OVERFLOW' }, f.socket)
  assert.match(f.socket.output, /^HTTP\/1.1 431 Request Header Fields Too Large\r\n/)
  const [headers, body] = f.socket.output.split('\r\n\r\n')
  assert.equal(Number(headers.match(/Content-Length: (\d+)/)[1]), Buffer.byteLength(body))
  assert.equal(f.logs.length, 1)
})

test('finished responses release their socket before a subsequent malformed request', () => {
  const f = fixture(), response = new EventEmitter()
  f.server.emit('request', { socket: f.socket }, response)
  response.emit('finish'); response.emit('close')
  f.server.emit('clientError', { code: 'HPE_INVALID_METHOD' }, f.socket)
  assert.match(f.socket.output, /^HTTP\/1.1 400 Bad Request/)
})

test('an idle request timeout returns 408 with a timeout diagnostic', () => {
  const f = fixture()
  f.server.emit('clientError', { code: 'ERR_HTTP_REQUEST_TIMEOUT' }, f.socket)
  assert.match(f.socket.output, /^HTTP\/1.1 408 Request Timeout/)
  assert.equal(f.logs[0].message, 'HTTP request timeout')
})
