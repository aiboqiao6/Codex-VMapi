/** Disposable network-none test container only. Never reads accounts or real vaults. */
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
const binary = process.argv[2]
const headful = process.argv.includes('--headful')
let display
if (headful) {
  display = spawn('Xvfb', [':97', '-screen', '0', '1440x900x24', '-nolisten', 'tcp'], {stdio:'ignore'})
  await new Promise(resolve => setTimeout(resolve, 500))
}
const server = http.createServer((_req,res) => res.end('<!doctype html><meta charset=utf-8><span id=emoji style="font:64px emoji">😀👨‍👩‍👧‍👦🏳️‍🌈🇯🇵👍🏽</span>'))
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
const origin = 'http://localhost:' + server.address().port
const flags = [binary,...(headful?[]:['--headless=new']),'--remote-debugging-pipe','--no-first-run','--no-default-browser-check',
  '--disable-background-networking','--disable-component-update','--user-data-dir=/tmp/feature-profile-'+process.pid,
  '--password-store=basic','--lang=en-US','--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=localhost;127.0.0.1']
flags.push('--disable-extensions')
const child=spawn(flags[0],flags.slice(1),{stdio:['ignore','ignore','pipe','pipe','pipe'],env:{...process.env,...(headful?{DISPLAY:':97'}:{})}})
let sequence=0,buffer='',stderr=''
child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-2000)})
const pending=new Map()
for(const pipe of [child.stdio[3],child.stdio[4]])pipe.on('error',()=>{})
child.stdio[4].setEncoding('utf8')
child.stdio[4].on('data',chunk=>{
  buffer+=chunk
  while(buffer.includes('\0')) {
    const split=buffer.indexOf('\0'),raw=buffer.slice(0,split);buffer=buffer.slice(split+1)
    if(!raw)continue
    const message=JSON.parse(raw),task=pending.get(message.id)
    if(task) {pending.delete(message.id);clearTimeout(task.timer);message.error?task.reject(new Error(message.error.message)):task.resolve(message.result)}
  }
})
child.on('exit',code=>{for(const task of pending.values()){clearTimeout(task.timer);task.reject(new Error('Browser exited '+code+': '+stderr))}pending.clear()})
function call(method,params={},sessionId) {
  return new Promise((resolve,reject)=>{
    const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(new Error('CDP timeout: '+method))},12000)
    pending.set(id,{resolve,reject,timer})
    child.stdio[3].write(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})})+'\0')
  })
}
const watchdog=setTimeout(()=>{child.kill('SIGKILL');process.exitCode=2},40000)
try {
  const version=await call('Browser.getVersion')
  const target=await call('Target.createTarget',{url:origin})
  const {sessionId}=await call('Target.attachToTarget',{targetId:target.targetId,flatten:true})
  await call('DOM.enable',{},sessionId);await call('CSS.enable',{},sessionId)
  let document
  for(let n=0;n<30;n++){document=await call('DOM.getDocument',{},sessionId);const query=await call('DOM.querySelector',{nodeId:document.root.nodeId,selector:'#emoji'},sessionId);if(query.nodeId)break;await new Promise(r=>setTimeout(r,100))}
  const node=await call('DOM.querySelector',{nodeId:document.root.nodeId,selector:'#emoji'},sessionId)
  const fonts=await call('CSS.getPlatformFontsForNode',{nodeId:node.nodeId},sessionId)
  const sampled=await call('Runtime.evaluate',{awaitPromise:true,returnByValue:true,expression:'('+ (async function(){
    const canvas=document.createElement('canvas');canvas.width=1200;canvas.height=160
    const context=canvas.getContext('2d');context.font='64px emoji';context.fillText('😀👨‍👩‍👧‍👦🏳️‍🌈🇯🇵👍🏽',0,96)
    const data=context.getImageData(0,0,canvas.width,canvas.height).data
    let coloredPixels=0;for(let n=0;n<data.length;n+=4)if(data[n+3]&&Math.max(data[n],data[n+1],data[n+2])-Math.min(data[n],data[n+1],data[n+2])>30)coloredPixels++
    const hash=await crypto.subtle.digest('SHA-256',data)
    const clientHints=navigator.userAgentData?await navigator.userAgentData.getHighEntropyValues(['architecture','bitness','platformVersion']):null
    return {coloredPixels,canvasHash:Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join(''),platform:navigator.platform,userAgent:navigator.userAgent,clientHints,language:navigator.language,secureContext:isSecureContext}
  }).toString()+')()'},sessionId)
  if(sampled.exceptionDetails)throw new Error(JSON.stringify(sampled.exceptionDetails))
  const targets=await call('Target.getTargets')
  const workers=targets.targetInfos.filter(t=>t.url.startsWith('chrome-extension://nngceckbapebfimnlniiiahkandclblb/')).map(t=>t.type)
  if(workers.length)throw new Error('Removed extension is still loaded')
  console.log(JSON.stringify({product:version.product,headful,fonts:fonts.fonts,...sampled.result.value,extensionTargets:workers,emojiMatch:execFileSync('fc-match',['emoji'],{encoding:'utf8'}).trim()}))
} finally {clearTimeout(watchdog);for(const t of pending.values())clearTimeout(t.timer);child.kill('SIGTERM');display?.kill('SIGTERM');server.close()}
