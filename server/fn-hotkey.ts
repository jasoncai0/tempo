import {spawn,execFile} from 'node:child_process'
import {mkdir,stat,rename,rm} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createInterface} from 'node:readline'
import {promisify} from 'node:util'
import {randomUUID} from 'node:crypto'

type Change=(event:'hotkey-status'|'hotkey-toggle'|'hotkey-session',value:string)=>void
type Driver=(line:(value:string)=>void,requestAccess?:boolean)=>()=>void
const run=promisify(execFile)
const source=fileURLToPath(new URL('../native/fn-hotkey.c',import.meta.url))
const binary=join(dirname(source),'..','data','native','viki-fn')
let building:Promise<void>|undefined
async function compile() {
  await mkdir(dirname(binary),{recursive:true})
  const [input,output]=await Promise.all([stat(source),stat(binary).catch(()=>null)])
  if(output && output.mtimeMs>=input.mtimeMs)return
  const temp=binary+'.'+process.pid
  try {
    await run('/usr/bin/xcrun',['clang','-O2',source,'-framework','ApplicationServices','-framework','Carbon','-o',temp])
    await rename(temp,binary)
  } finally {await rm(temp,{force:true})}
}
const launch:Driver=(line,requestAccess=false)=>{
  let closed=false,child:ReturnType<typeof spawn>|undefined
  if(process.platform!=='darwin'){line('browser');return ()=>{}}
  building??=compile().finally(()=>{building=undefined})
  void building.then(()=>{
    if(closed)return
    child=spawn(binary,requestAccess?['--request-access']:[],{stdio:['pipe','pipe','ignore']})
    const lines=createInterface({input:child.stdout!})
    let terminal=false
    lines.on('line',s=>{if(s==='permission')terminal=true;if(!closed)line(s)})
    child.once('error',()=>{terminal=true;if(!closed)line('unavailable')})
    child.once('close',()=>{if(!closed && !terminal)line('unavailable')})
  }).catch(()=>{if(!closed)line('unavailable')})
  return ()=>{closed=true;child?.stdin?.end();child?.kill()}
}

// A lease belongs to one live workbench connection and one microphone start.
export function createFnHotkey(start:Driver=launch){
  const pages=new Map<string,{client:string;send:Change;lastFocus:number;sequence:number}>()
  let focusOrder=0
  let selected:string|undefined,stop:(()=>void)|undefined,status='starting'
  let owner:{session:string;capture:string}|undefined
  let held:{source:string;target:string}|undefined
  function begin(source:string,session?:string) {
    const target=owner?.session || session
    if(held || !target || !pages.has(target))return
    held={source,target}
    pages.get(target)!.send('hotkey-toggle','down')
  }
  function end() {
    if(!held)return
    const target=held.target
    held=undefined
    pages.get(target)?.send('hotkey-toggle','up')
  }
  function input(line:string) {
    if(line==='down' || line==='up'){
      if(status==='native'){
        if(line==='down')begin('native',selected)
        else if(held?.source==='native')end()
      }
    } else if(['native','permission','unavailable','browser'].includes(line)){
      if(line!==status)end()
      status=line
      for(const page of pages.values())page.send('hotkey-status',status)
    }
  }
  return {
    attach(client:string,send:Change) {
      const key=randomUUID();pages.set(key,{client,send,lastFocus:selected?0:++focusOrder,sequence:0});selected??=key
      send('hotkey-session',key)
      send('hotkey-status',status)
      if(!stop)stop=start(input)
      return ()=>{
        pages.delete(key)
        if(held?.target===key || held?.source===key)end()
        if(owner?.session===key)owner=undefined
        if(selected===key)selected=[...pages].sort((a,b)=>b[1].lastFocus-a[1].lastFocus)[0]?.[0]
        if(!pages.size){stop?.();stop=undefined;status='starting'}
      }
    },
    enable(client:string){
      if(![...pages.values()].some(page=>page.client===client) || status==='native' || status==='starting')return
      end();stop?.();status='starting';stop=start(input,true)
    },
    focus(client:string){
      const match=[...pages].reverse().find(([,page])=>page.client===client)
      if(match){const [key,page]=match;page.lastFocus=++focusOrder;selected=key}
    },
    claim(client:string,session:string,capture:string,fn=false){
      if(pages.get(session)?.client!==client || (held && held.target!==session) ||
         (fn && held?.target!==session) || (owner && (owner.session!==session || owner.capture!==capture)))return false
      owner={session,capture};return true
    },
    release(client:string,session:string,capture:string){
      if(pages.get(session)?.client===client && owner?.session===session && owner.capture===capture)owner=undefined
    },
    press(client:string,session:string,phase:'down'|'up',sequence:number){
      const page=pages.get(session)
      if(!page || page.client!==client || status==='native' || sequence<=page.sequence)return
      page.sequence=sequence
      if(held?.source===session)end()
      if(phase==='down')begin(session,session)
    }
  }
}
