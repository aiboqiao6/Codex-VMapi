/** Local preview UI with all mutations intercepted. No real account actions. */
import fs from 'node:fs'
import assert from 'node:assert/strict'
const { chromium } = await import(process.env.VM2API_PLAYWRIGHT_MODULE || 'playwright')
const key=JSON.parse(fs.readFileSync('.runtime/host-secrets.json')).VM2API_API_KEY
const browser=await chromium.launch({headless:true})
const context=await browser.newContext({viewport:{width:1440,height:1000},permissions:['clipboard-read','clipboard-write']})
await context.addInitScript(token=>localStorage.setItem('kin_console_token',token),key)
let created=false,ready=false,session=null
const operations=[],errors=[],vm={id:'vm-9999',name:'隔离界面测试',family:'codex',platform:'openai',status:'stopped',runtime_type:'docker',kernel:'ubuntu-24.04',has_token:false,proxy:{id:'fake',host:'test.invalid',port:1080},can_import_credential:true,browser_environment:{schema:1,kernel:'standard-156',name:'Chromium',version:'156'}}
const page=await context.newPage()
page.on('pageerror',e=>errors.push(e.message))
await page.route('**/api/**',async route=>{
 const req=route.request(),url=new URL(req.url()),p=url.pathname
 const reply=data=>route.fulfill({json:{ok:true,data}})
 if(p==='/api/panel/browser-options')return reply({kernels:[{id:'standard-156',name:'Chromium',version:'156'},{id:'fingerprint-153',name:'Fingerprint Chromium',version:'153'}]})
 if(p==='/api/panel/browser-hardware-draft'){operations.push('random');return reply({resources:{memory:'2g',docker_cpus:2},identity:{hostname:'desktop-random',machine_id:'a'.repeat(32),mac:'02:00:00:11:22:33'}})}
 if(p==='/api/panel/vms/create'){operations.push('create');const body=req.postDataJSON();assert.equal(body.browser.kernel,'standard-156');assert.equal(body.start,false);assert.equal(body.timezone,undefined);assert.equal(body.region,undefined);assert.equal(body.locale,undefined);assert.equal(body.node_id,undefined);assert.equal(body.hardware.resources.memory,'4g');assert.equal(body.hardware.resources.docker_cpus,4);assert.equal(body.hardware.identity.hostname,'desktop-random');created=true;return reply({vm:{id:vm.id}})}
 if(p.includes('/browser/')){const action=p.split('/').at(-1);if(action!=='status')operations.push(action);if(action==='prepare')ready=true;if(action==='ticket')return reply({ticket:'test-ticket'});return reply({ready,browser_open:false,login:session})}
 if(p.endsWith('/oauth/login/start')){operations.push('login');session={id:'test-login',status:'pending',auth_url:'https://auth.openai.com/oauth/authorize?state=manual-test'};return reply(session)}
 if(req.method()!=='GET')throw new Error('Unexpected mutation blocked: '+p)
 const result=await fetch('http://127.0.0.1:8789'+p+url.search,{headers:{Authorization:'Bearer '+key}})
 const payload=await result.json()
 if(p==='/api/panel/dashboard' && created)payload.data.vms.push(vm)
 return route.fulfill({status:result.status,json:payload})
})
try{
 await page.goto('http://127.0.0.1:8793/#/import')
 await page.getByRole('radiogroup',{name:'内存上限',exact:true}).getByRole('radio',{name:'4 GiB',exact:true}).click()
 await page.getByRole('radiogroup',{name:'CPU 配额',exact:true}).getByRole('radio',{name:'4 CPU',exact:true}).click()
 assert.equal(await page.getByRole('heading',{name:'平台',exact:true}).count(),0)
 assert.equal(await page.getByRole('heading',{name:'系统',exact:true}).count(),0)
 assert.equal(await page.getByRole('heading',{name:'放置',exact:true}).count(),0)
 assert.equal(await page.getByRole('textbox',{name:'共享时区（IANA）',exact:true}).count(),0)
 await page.getByRole('button',{name:'刷新：重新随机设备参数'}).click()
 await page.screenshot({path:'.runtime/docker-import-resources.png',fullPage:true})
 await page.getByRole('button',{name:'创建空槽',exact:true}).click()
 await page.getByRole('button',{name:'准备 Docker 环境',exact:true}).waitFor()
 for(const label of ['平台','形态','系统','放置']) {
  assert.equal(await page.locator('dt').filter({hasText:new RegExp('^'+label+'$')}).count(),0, 'Created browser summary must omit '+label)
 }
 assert.equal(await page.getByText('Ubuntu 24.04',{exact:true}).count(),0, 'Browser receipt must omit fixed OS')
 await page.getByRole('button',{name:'准备 Docker 环境',exact:true}).click()
 await page.getByRole('button',{name:'生成登录链接',exact:true}).click()
 await page.getByRole('textbox',{name:'官方登录链接'}).waitFor()
 assert.equal(page.url().includes('auth.openai.com'),false)
 await page.getByRole('button',{name:'复制链接',exact:true}).click()
 assert.match(await page.evaluate(()=>navigator.clipboard.readText()),/^https:\/\/auth.openai.com/)
 await page.getByRole('button',{name:'打开浏览器',exact:true}).click()
 await page.getByRole('dialog',{name:'Docker browser'}).waitFor()
 await page.getByRole('textbox',{name:'Shared clipboard'}).waitFor()
 await page.getByRole('button',{name:'Send to remote',exact:true}).waitFor()
 await page.getByRole('button',{name:'Copy to local',exact:true}).waitFor()
 await page.getByRole('button',{name:'Close viewer',exact:true}).click()
 assert.equal(operations.includes('cancel'),false)
 assert.equal(operations.includes('close'),false)
 await page.screenshot({path:'.runtime/docker-browser-ui.png',fullPage:true})
 assert.deepEqual(errors,[])
 console.log(JSON.stringify({operations,manual_login_only:true,minimize_keeps_session:true,errors}))
}finally{await browser.close()}
