import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createFnHotkey} from '../server/fn-hotkey.ts'
import {createDemoHttp} from '../server/http.ts'
import {bindFnHotkey} from '../public/fn-hotkey.js'

test('native down and up stay with one workbench across focus changes, driver loss or detachment',()=>{
  const a:string[]=[],b:string[]=[]
  let emit:(line:string)=>void=()=>{},stopped=0
  const hotkey=createFnHotkey(listener=>{emit=listener;emit('native');return ()=>{stopped++}})
  const closeA=hotkey.attach('a',(k,v)=>{if(k==='hotkey-toggle')a.push(v)})
  const closeB=hotkey.attach('b',(k,v)=>{if(k==='hotkey-toggle')b.push(v)})
  emit('down');emit('down');hotkey.focus('b');emit('up');emit('up')
  assert.deepEqual(a,['down','up']);assert.deepEqual(b,[])
  emit('down');emit('unavailable')
  assert.deepEqual(b,['down','up'])
  emit('native');emit('down');closeB();emit('up')
  assert.deepEqual(a,['down','up'])
  emit('down');emit('up');closeA()
  assert.deepEqual(a,['down','up','down','up'])
  assert.equal(stopped,1)
})

test('bare Fn starts immediately and releases once on keyup, chord, blur or native driver takeover',()=>{
  const target=new EventTarget(), phases:string[]=[]
  const fn=bindFnHotkey(target,{toggle:phase=>phases.push(phase)})
  const key=(type:string,key='Fn',fields={})=>{
    const e=Object.assign(new Event(type,{cancelable:true}),{key,...fields})
    target.dispatchEvent(e);return e.defaultPrevented
  }
  assert.equal(key('keydown'),true)
  assert.deepEqual(phases,['down'])
  key('keydown','Fn',{repeat:true});key('keyup');key('keyup')
  key('keydown');assert.equal(key('keydown','ArrowUp'),false);key('keyup')
  key('keydown');target.dispatchEvent(new Event('blur'));key('keyup')
  key('keydown','Fn',{shiftKey:true});key('keyup')
  key('keydown');fn.update('native');key('keyup')
  assert.deepEqual(phases,['down','up','down','up','down','up','down','up'])
  key('keydown');key('keyup');fn.dispatch('down');fn.dispatch('down');fn.reset();fn.dispatch('up')
  assert.deepEqual(phases.slice(8),['down','up'])
  fn.close()
})

test('browser Fn pairs with the existing microphone owner and rejects late claims or reordered presses',()=>{
  const manager=createFnHotkey(emit=>{emit('browser');return ()=>{}})
  const a:string[]=[],b:string[]=[];let first='',second=''
  const closeA=manager.attach('a',(event,value)=>{if(event==='hotkey-session')first=value;if(event==='hotkey-toggle')a.push(value)})
  const closeB=manager.attach('b',(event,value)=>{if(event==='hotkey-session')second=value;if(event==='hotkey-toggle')b.push(value)})
  assert.ok(manager.claim('a',first,'button'))
  manager.press('b',second,'down',1);manager.focus('b')
  manager.press('b',second,'up',2)
  assert.deepEqual(a,['down','up'])
  assert.deepEqual(b,[])
  manager.release('a',first,'button')
  assert.equal(manager.claim('a',first,'late',true),false)
  manager.press('b',second,'up',4);manager.press('b',second,'down',3)
  assert.deepEqual(b,[])
  manager.press('b',second,'down',5)
  assert.equal(manager.claim('a',first,'wrong-page'),false)
  assert.ok(manager.claim('b',second,'held',true))
  manager.press('b',second,'up',6)
  manager.release('b',second,'held')
  assert.equal(manager.claim('b',second,'late',true),false)
  assert.deepEqual(b,['down','up'])
  closeA();closeB()
})

test('closing the browser key source releases a different page holding its microphone',()=>{
  const manager=createFnHotkey(emit=>{emit('browser');return ()=>{}})
  let owner='',source=''
  const phases:string[]=[]
  const closeOwner=manager.attach('owner',(name,value)=>{if(name==='hotkey-session')owner=value;if(name==='hotkey-toggle')phases.push(value)})
  const closeSource=manager.attach('source',(name,value)=>{if(name==='hotkey-session')source=value})
  assert.ok(manager.claim('owner',owner,'button'))
  manager.press('source',source,'down',1)
  closeSource()
  assert.deepEqual(phases,['down','up'])
  closeOwner()
})

test('a disconnected page leaves browser Fn key events alone',()=>{
  const target=new EventTarget();let count=0
  const fn=bindFnHotkey(target,{available:()=>false,toggle:()=>count++})
  for(const type of ['keydown','keyup']){
    const event=Object.assign(new Event(type,{cancelable:true}),{key:'Fn'})
    target.dispatchEvent(event);assert.equal(event.defaultPrevented,false)
  }
  assert.equal(count,0);fn.close()
})
test('plain state streams never grab Fn, stale connections cannot open the microphone',async()=>{
  let starts=0,stops=0
  const fnHotkey=createFnHotkey(emit=>{starts++;emit('browser');return ()=>{stops++}})
  const engine={snapshot:()=>({}),submit:()=>{},act:()=>{},disconnect:()=>{}}
  const app=createDemoHttp({fnHotkey,engine,handleVoice:async()=>false})
  await new Promise<void>(done=>app.server.listen(0,'127.0.0.1',done))
  const address=app.server.address(),base='http://127.0.0.1:'+address.port
  const controllers:AbortController[]=[]
  async function stream(query:string){
    const controller=new AbortController();controllers.push(controller)
    const response=await fetch(base+'/api/events?'+query,{signal:controller.signal})
    const packet=await response.body!.getReader().read()
    return {controller,text:new TextDecoder().decode(packet.value)}
  }
  try{
    await stream('clientId=monitor')
    assert.equal(starts,0)
    const page=await stream('clientId=workspace&fn=1')
    assert.equal(starts,1)
    const session=page.text.match(/event: hotkey-session\ndata: ([^\n]+)/)?.[1]
    assert.ok(session)
    const claim=()=>fetch(base+'/api/hotkey/claim',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({session,clientId:'workspace',capture:'capture-a'})})
    assert.equal((await claim()).status,200)
    page.controller.abort()
    for(let turn=0;!stops && turn<100;turn++)await new Promise(done=>setTimeout(done,5))
    assert.equal(stops,1)
    assert.equal((await claim()).status,409)
  }finally{for(const controller of controllers)controller.abort();await app.close()}
})
test('macOS event filter compiles and recognises native Fn flags, repeats and chords',{skip:process.platform!=='darwin'},()=>{
  const folder=mkdtempSync(join(tmpdir(),'viki-fn-test-')),binary=join(folder,'fn')
  try {
    execFileSync('/usr/bin/xcrun',['clang',new URL('../native/fn-hotkey.c',import.meta.url).pathname,'-framework','Carbon','-framework','ApplicationServices','-o',binary])
    execFileSync(binary,['--self-test'])
  }finally{rmSync(folder,{recursive:true,force:true})}
})
