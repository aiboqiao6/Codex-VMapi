/** RFB clipboard round trip on a newly created lab container, using dummy text only. */
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
const run = promisify(execFile)
const xlib = `import ctypes as c
x=c.CDLL('libX11.so.6'); x.XOpenDisplay.argtypes=[c.c_char_p]; x.XOpenDisplay.restype=c.c_void_p
d=x.XOpenDisplay(b':99')
if not d: raise RuntimeError('X display unavailable')
x.XCloseDisplay.argtypes=[c.c_void_p]
x.XSync.argtypes=[c.c_void_p,c.c_int]
`

export async function probeRfbClipboard(url, id) {
  const local = 'local-clipboard-test\nhttps://example.invalid/login'
  const remote = 'remote-clipboard-test\nsecond line'
  const ws = new WebSocket(url, {origin:'http://127.0.0.1:18890'})
  let phase = 0, stage='handshake', buffer = Buffer.alloc(0), resolveReady, resolveRemote, rejectTest, bytesPerPixel=4
  const ready = new Promise((resolve,reject) => {resolveReady=resolve;rejectTest=reject})
  const received = new Promise(resolve => {resolveRemote=resolve})
  ws.on('error', rejectTest)
  ws.on('message', data => {
    buffer = Buffer.concat([buffer, data])
    for (;;) {
      if (phase === 0) {
        if (buffer.length < 12) return
        buffer=buffer.subarray(12); ws.send('RFB 003.008\n'); phase=1
      } else if (phase === 1) {
        if (buffer.length < 1 || buffer.length < 1+buffer[0]) return
        assert.ok(buffer.subarray(1,1+buffer[0]).includes(1))
        buffer=buffer.subarray(1+buffer[0]); ws.send(Buffer.from([1])); phase=2
      } else if (phase === 2) {
        if (buffer.length < 4) return
        assert.equal(buffer.readUInt32BE(),0);buffer=buffer.subarray(4);ws.send(Buffer.from([1]));phase=3
      } else if (phase === 3) {
        if (buffer.length < 24 || buffer.length < 24+buffer.readUInt32BE(20)) return
        bytesPerPixel=buffer[4]/8
        buffer=buffer.subarray(24+buffer.readUInt32BE(20)); phase=4
        ws.send(Buffer.from([2,0,0,0])) // No framebuffer updates requested in this clipboard-only test.
        ws.send(Buffer.from([3,0,0,0,0,0,0,1,0,1]))
        const text=Buffer.from(local,'latin1'), message=Buffer.alloc(8+text.length)
        message[0]=6;message.writeUInt32BE(text.length,4);text.copy(message,8);ws.send(message);resolveReady()
      } else {
        if (buffer.length && buffer[0]===0) {
          if(buffer.length<4)return
          const rectangles=buffer.readUInt16BE(2)
          let offset=4
          for(let n=0;n<rectangles;n++) {
            if(buffer.length<offset+12)return
            assert.equal(buffer.readInt32BE(offset+8),0)
            offset+=12+buffer.readUInt16BE(offset+4)*buffer.readUInt16BE(offset+6)*bytesPerPixel
            if(buffer.length<offset)return
          }
          buffer=buffer.subarray(offset);continue
        }
        if (buffer.length < 8) return
        assert.equal(buffer[0],3)
        const length=buffer.readUInt32BE(4);if(buffer.length < 8+length)return
        const text=buffer.subarray(8,8+length).toString('latin1');buffer=buffer.subarray(8+length)
        if(text === remote)resolveRemote(text)
      }
    }
  })
  const timeout = new Promise((_,reject) => {const timer=setTimeout(()=>reject(new Error('Clipboard round trip timed out at RFB phase '+phase+', '+stage)),35000);timer.unref()})
  try {
    await Promise.race([ready,timeout])
    stage='checking local to remote'
    let copied
    for(let attempt=0;attempt<30;attempt++) {
      const result=await run('docker',['exec',id,'python3','-c',xlib+`
x.XFetchBytes.argtypes=[c.c_void_p,c.POINTER(c.c_int)];x.XFetchBytes.restype=c.c_void_p
n=c.c_int();p=x.XFetchBytes(d,c.byref(n));print(c.string_at(p,n.value).decode('latin1') if p else '',end='')
x.XCloseDisplay(d)
`])
      copied=result.stdout;if(copied===local)break
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    assert.equal(copied,local)
    // x11vnc delays initial selection export for 15 seconds after a new client.
    await new Promise(resolve=>setTimeout(resolve,16000))
    stage='checking remote to local'
    const owner=run('docker',['exec',id,'python3','-c',fs.readFileSync(new URL('./x11-clipboard-owner.py',import.meta.url),'utf8'),remote])
    owner.catch(rejectTest)
    assert.equal(await Promise.race([received,timeout,owner.then(result=>{throw new Error('Selection provider exited: '+result.stdout)})]),remote)
    await owner
    return {local_to_remote:true,remote_to_local:true,multiline:true}
  } finally {ws.close()}
}
