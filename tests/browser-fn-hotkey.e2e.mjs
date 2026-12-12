import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {startDemo} from '../server/main.ts'
Object.assign(process.env,{PORT:'0',VIKI_DB:':memory:',OPENAI_API_KEY:'fn-fixture'})
const app=await startDemo(),url='http://127.0.0.1:'+app.server.address().port
const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT||'playwright')
let browser
try{
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream']})
  const context=await browser.newContext(),page=await context.newPage()
  const errors=[]
  context.setDefaultTimeout(10000)
  context.on('weberror',e=>errors.push(e.error().message))
  await context.addInitScript(()=>{
    if(!navigator.mediaDevices)return
    const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia=async opts=>{
      if(window.holdPermission)await new Promise(resolve=>{window.allowMicrophone=resolve})
      const stream=await original(opts)
      window.fnStream=stream
      return stream
    }
    const BrowserEvents=window.EventSource
    window.EventSource=class {
      constructor(path){
        if(!path.startsWith('/api/voice/')){
          const events=new BrowserEvents(path)
          if(path.startsWith('/api/events'))window.fnEvents=events
          return events
        }
        setTimeout(()=>this.onmessage?.({data:JSON.stringify({type:'ready'})}),30)
      }
      close(){}
    }
  })
  await context.route('**/api/voice/start',route=>route.fulfill({json:{connectionId:'fn-test'}}))
  await context.route('**/api/voice/fn-test/audio',route=>route.fulfill({json:{ok:true}}))
  await context.route('**/api/voice/fn-test/close',route=>route.fulfill({json:{ok:true}}))
  const cold=await context.newPage()
  await cold.goto(url)
  const cdp=await context.newCDPSession(cold)
  const coldStart=await cdp.send('Runtime.evaluate',{userGesture:false,awaitPromise:true,returnByValue:true,expression:`
    (async()=>{
      while(!window.fnEvents || document.querySelector('#voice-connect').disabled)await new Promise(r=>setTimeout(r,15))
      const mode=navigator.userActivation.hasBeenActive
      window.fnEvents.dispatchEvent(new MessageEvent('hotkey-status',{data:'native'}))
      window.fnEvents.dispatchEvent(new MessageEvent('hotkey-toggle',{data:'down'}))
      return {priorActivation:mode,focused:document.activeElement.id,opened:!!window.fnStream}
    })()`})
  assert.deepEqual(coldStart.result.value,{priorActivation:false,focused:'voice-connect',opened:false})
  await cold.evaluate(()=>window.fnEvents.dispatchEvent(new MessageEvent('hotkey-toggle',{data:'up'})))
  await cold.keyboard.press('Enter')
  await listening(cold,true)
  // A held Fn in page B takes over page A's existing button-started session.
  async function activate(tab) {
    await tab.goto(url)
    await tab.getByRole('button',{name:'手动提交',exact:true}).click()
    await tab.waitForFunction(()=>!document.querySelector('#voice-connect').disabled)
  }
  function key(tab,type,key='Fn',repeat=false) {
    return tab.evaluate(({type,key,repeat})=>document.activeElement.dispatchEvent(
      new KeyboardEvent(type,{key,code:key,bubbles:true,cancelable:true,repeat})),{type,key,repeat})
  }
  function listening(tab,expected) {
    return tab.waitForFunction(expected=>{
      const track=window.fnStream?.getAudioTracks()[0]
      const connected=document.querySelector('#voice-connect').getAttribute('aria-pressed')==='true'
      return expected ? track?.readyState==='live' && track.enabled && connected :
        track?.readyState==='ended' && !connected
    },expected)
  }
  const phaseResponse=(tab,phase)=>tab.waitForResponse(response=>
    response.url().endsWith('/api/hotkey/press') && response.request().postDataJSON()?.phase===phase)
  await activate(page)
  const input=page.locator('#message-input')
  await input.fill('保留原来的输入')
  const tookOver=phaseResponse(page,'down')
  await key(page,'keydown')
  assert.equal((await tookOver).status(),200)
  assert.equal(await page.evaluate(()=>Boolean(window.fnStream)),false)
  await key(page,'keyup')
  await listening(cold,false)
  await cold.close()

  await key(page,'keydown')
  await listening(page,true)
  await key(page,'keydown','Fn',true)
  await key(page,'keyup')
  await listening(page,false)
  assert.equal(await input.inputValue(),'保留原来的输入')
  await key(page,'keydown')
  await listening(page,true)
  await key(page,'keydown','ArrowUp')
  await listening(page,false)
  await key(page,'keyup')
  assert.equal(await page.getByRole('button',{name:'手动提交',exact:true}).getAttribute('aria-pressed'),'true')

  // Release before the server receives a capture claim.
  const fast=await context.newPage()
  await activate(fast)
  const started=fast.waitForRequest(request=>request.url().endsWith('/api/hotkey/claim'))
  const release=Promise.withResolvers()
  await fast.route('**/api/hotkey/claim',async route=>{await release.promise;await route.continue()})
  await key(fast,'keydown')
  await started
  const ended=phaseResponse(fast,'up')
  await key(fast,'keyup')
  assert.equal((await ended).status(),200)
  const refused=fast.waitForResponse(response=>response.url().endsWith('/api/hotkey/claim'))
  release.resolve()
  assert.equal((await refused).status(),409)
  assert.equal(await fast.evaluate(()=>Boolean(window.fnStream)),false)
  await fast.unroute('**/api/hotkey/claim')

  // A microphone permission grant arriving after keyup cannot restart recording.
  await fast.evaluate(()=>{window.holdPermission=true})
  await key(fast,'keydown')
  await fast.waitForFunction(()=>typeof window.allowMicrophone==='function')
  const permissionUp=phaseResponse(fast,'up')
  await key(fast,'keyup')
  await permissionUp
  await fast.evaluate(()=>window.allowMicrophone())
  await fast.waitForFunction(()=>{
    const track=window.fnStream?.getAudioTracks()[0]
    return track?.readyState==='ended'
  })
  await fast.close()

  await key(page,'keydown')
  await listening(page,true)
  await page.evaluate(()=>{window.fnEvents.close();window.fnEvents.onerror()})
  await listening(page,false)
  assert.equal(await page.locator('#voice-connect').isDisabled(),true)
  assert.deepEqual(errors,[])
  console.log('Chrome Fn 验证通过：浏览器首次激活、两页共享一个按压、按住开始与松开结束、组合键释放、迟到的麦克风请求和断线停录。')
}finally{await browser?.close();await app.stop()}
