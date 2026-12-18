import {createServer, type Server, type IncomingMessage, type ServerResponse} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import type {createInbox} from './inbox.ts';
import {createFnHotkey} from './fn-hotkey.ts';
import {validRevision} from './draft-presentation.ts';
import type {TraceStore} from './trace.ts';

type Snapshot = Record<string, any>;
type Input = Record<string, any>;
type Engine = {
  snapshot: () => Snapshot;
  setDeliveryGate?:(check:()=>boolean)=>void;
  submit: (input:Input) => unknown;
  act: (input:Input) => unknown;
  connect?:(id:string)=>void;
  sendContextFor?:(id:string)=>string;
  disconnect: (id?:string,scope?:'voice'|'page'|'last-page') => unknown;
  recordVoice?: (event:Input)=>unknown;
  readDraftVersion?:(taskId:string,revision:number)=>unknown;
  traces?: TraceStore;
};
type HttpOptions = {
  fnHotkey?:ReturnType<typeof createFnHotkey>;
  engine:Engine;
  handleVoice:(req:IncomingMessage,res:ServerResponse,path:string)=>Promise<boolean>;
  runtime?:()=>object;
  inbox?:ReturnType<typeof createInbox>;
  tempo?:{handle:(req:IncomingMessage,res:ServerResponse,path:string,url:URL)=>Promise<boolean>};
  server?:Server;
};
const actions=new Set(['focus','choose','requestSend','confirmDraft','approve','confirmPreparedSend','revokeSendPermission','confirmSpoken','reject','dismissApproval','forget','editMemory','simulateFailure','clearSimulatedFailure','clearConversation','newSession','selectSession','archiveSession','unarchiveSession','renameSession']);
const files=new URL('../public/',import.meta.url);
const types:Record<string,string>={html:'text/html',js:'text/javascript',css:'text/css',svg:'image/svg+xml',woff2:'font/woff2',ico:'image/x-icon'};
export function fail(status:number,message:string):never {throw Object.assign(new Error(message),{status});}
export function json(res:ServerResponse,status:number,value:unknown) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(value));
}
function textValue(value:unknown,max:number) {return typeof value==='string' && value.trim().length>0 && value.length<=max;}
export async function readInput(req:IncomingMessage):Promise<Input> {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')) fail(415,'请使用 JSON 提交');
  let size=0;const chunks:Buffer[]=[];
  for await(const chunk of req) {
    size+=chunk.length;
    if(size>180_000) fail(413,'这次输入过长，请分段提交');
    chunks.push(chunk);
  }
  try {
    const value=JSON.parse(Buffer.concat(chunks).toString());
    if(value && typeof value==='object' && !Array.isArray(value)) return value;
  } catch {}
  fail(400,'输入格式无效');
}

export function localRequestURL(req:IncomingMessage) {
  const host=req.headers.host||'';
  if(!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) fail(403,'仅限本机访问');
  const origin='http://'+host;
  if(req.headers.origin && req.headers.origin!==origin) fail(403,'该请求来自其他页面');
  return new URL(req.url||'/',origin);
}

export function createDemoHttp({engine,handleVoice,fnHotkey=createFnHotkey(report=>{report('browser');return ()=>{}}),runtime=()=>({}),inbox,tempo,server=createServer()}:HttpOptions) {
  const streams=new Map<ServerResponse,string>();
  // A page remains connected during the EventSource reconnect grace period.
  const pages=new Set<string>();
  const guards=new Map<string,{active:boolean;sequence:number}>();
  const disconnectTimers=new Map<string,ReturnType<typeof setTimeout>>();
  let workingInputs=0,scheduled=false,closed=false;
  const inflight=new Map<string,{text:string;work:Promise<void>}>();
  engine.setDeliveryGate?.(()=>!closed&&!workingInputs&&!inbox?.hasPending()&&![...guards.values()].some(g=>g.active));
  async function deliver(input:Input){
    const existing=inflight.get(input.id);
    if(existing){
      if(existing.text!==input.text)fail(409,'同一消息编号的内容发生了变化');
      return existing.work;
    }
    if(inbox && !inbox.claim(input))return;
    workingInputs++;
    const work=Promise.resolve().then(()=>engine.submit(inbox?inbox.delivery(input.id):input)).then(()=>{inbox?.done(input.id);})
      .catch(error=>{
        // Definitive client errors can release the delivery. Ambiguous failures
        // remain durable for recovery; a retained segment can still be discarded.
        const status=error.status||error.statusCode;
        if(status>=400 && status<500)inbox?.reject(input.id);
        throw error;
      })
      .finally(()=>{workingInputs--;inflight.delete(input.id);});
    inflight.set(input.id,{text:input.text,work});
    return work;
  }
  function snapshot(){
    const state=engine.snapshot();
    return {...state,traceVersion:engine.traces?.revision(),guarded:Boolean(state.guarded || inbox?.hasPending() || workingInputs || [...guards.values()].some(g=>g.active)),runtime:runtime()};
  }
  function forPage(state:Snapshot,id?:string){
    return id&&engine.sendContextFor?{...state,sendContextId:engine.sendContextFor(id)}:state;
  }
  function publish(){
    if(scheduled || closed)return;
    scheduled=true;
    queueMicrotask(()=>{
      scheduled=false;
      if(!streams.size || closed)return;
      const state=snapshot();
      for(const [res,id] of streams) if(!res.destroyed) res.write('event: state\ndata: '+JSON.stringify(forPage(state,id))+'\n\n');
    });
  }
  async function disconnected(id:string,leaving:boolean) {
    if(leaving){
      if(!pages.delete(id))return;
      clearTimeout(disconnectTimers.get(id));
      disconnectTimers.delete(id);
    }
    guards.delete(id);
    await engine.disconnect(id,leaving?(pages.size?'page':'last-page'):'voice');
    publish();
  }
  server.on('request',async(req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Frame-Options','DENY');
    try {
      const url=localRequestURL(req);
      const path=url.pathname;
      if(path.startsWith('/api/voice/') && await handleVoice(req,res,path)) return;
      if(path.startsWith('/api/tempo/') && tempo && await tempo.handle(req,res,path,url)) return;
      if(req.method==='GET' && path==='/api/health') return json(res,200,{ok:true,app:'viki'});
      if(req.method==='GET' && path==='/api/state') return json(res,200,forPage(snapshot(),url.searchParams.get('clientId')||''));
      if(path.startsWith('/api/traces')){
        if(!engine.traces)fail(404,'追踪记录不可用');
        if(req.method==='GET' && path==='/api/traces'){
          return json(res,200,{traces:engine.traces.listTraces({limit:Number(url.searchParams.get('limit'))||50}),revision:engine.traces.revision()});
        }
        const traceMatch=path.match(/^\/api\/traces\/([^/]+)$/);
        if(traceMatch){
          if(req.method!=='GET')fail(405,'此接口仅支持读取追踪记录');
          let traceId:string;
          try{traceId=decodeURIComponent(traceMatch[1]);}catch{fail(400,'追踪编号无效');}
          if(!textValue(traceId,160))fail(400,'追踪编号无效');
          const result=engine.traces.getTrace(traceId);
          if(!result)fail(404,'未找到这条追踪记录');
          return json(res,200,result);
        }
        fail(404,'接口不存在');
      }
      const versionPath=path.match(/^\/api\/drafts\/([^/]+)\/versions\/([^/]+)$/);
      if(versionPath){
        if(req.method!=='GET')fail(405,'此接口仅支持读取草稿版本');
        let taskId:string;
        try{taskId=decodeURIComponent(versionPath[1]);}catch{fail(400,'草稿编号无效');}
        const revision=Number(versionPath[2]);
        if(!textValue(taskId,160)||!/^\d+$/.test(versionPath[2])||!validRevision(revision))fail(400,'草稿编号或版本无效');
        const document=engine.readDraftVersion?.(taskId,revision);
        if(!document)fail(404,'此版本正文暂不可用');
        return json(res,200,{document});
      }
      if(req.method==='POST' && path==='/api/trace'){
        const input=await readInput(req);
        const names:Record<string,string>={
          'voice.onset':'用户开始发言','voice.partial':'首段字幕已到达','voice.final':'语音段已定稿',
          'voice.submit':'发言已提交','voice.playback.start':'回复开始播放','voice.playback.stopped':'播报已停止',
          'voice.playback.streamEnd':'回复音频流已接收完毕',
          'document.opened':'已打开草稿版本','document.read.started':'已开始朗读草稿正文',
          'document.read.completed':'已读完草稿正文','document.read.interrupted':'草稿朗读已中断',
          'document.read.failed':'草稿读取或朗读失败'
        };
        if(typeof input.type!=='string'||!Object.hasOwn(names,input.type)||!Number.isSafeInteger(input.at)||Math.abs(Date.now()-input.at)>86_400_000)fail(400,'事件无效');
        const event:Input={type:input.type,text:names[input.type],at:input.at};
        if(input.type.startsWith('document.')){
          if(!textValue(input.taskId,160)||!validRevision(input.revision)||
            (input.messageId!==undefined&&!textValue(input.messageId,160))||
            (input.source!==undefined&&!['auto','explicit','panel','link','history','deeplink'].includes(input.source))||
            (input.reason!==undefined&&!['missing','fetch','playback','stopped','superseded'].includes(input.reason)))fail(400,'文档事件无效');
          Object.assign(event,{taskId:input.taskId,revision:input.revision,messageId:input.messageId,source:input.source,reason:input.reason});
        }
        for(const key of ['id','segmentId','connectionId','clientId','mode','turnId'])if(textValue(input[key],160))event[key]=input[key];
        if(Array.isArray(input.segmentIds))event.segmentIds=input.segmentIds.filter((v:unknown)=>textValue(v,160)).slice(0,150);
        if(event.type==='voice.onset' && event.segmentId && inbox)event.globalSequence=inbox.observeOnset(event.segmentId);
        engine.recordVoice?.(event);
        return json(res,200,{ok:true});
      }
      if(req.method==='GET' && path==='/api/inbox/pending')return json(res,200,{segments:inbox?.pending()??[],sequence:inbox?.sequence()??0});
      if(req.method==='POST' && inbox && ['/api/inbox/segments','/api/inbox/discard'].includes(path)){
        const input=await readInput(req);
        if(path.endsWith('segments'))inbox.record(input);
        else inbox.discard(input.segmentIds);
        publish();
        return json(res,200,{ok:true});
      }
      if(req.method==='POST' && ['/api/hotkey/focus','/api/hotkey/enable','/api/hotkey/press','/api/hotkey/claim','/api/hotkey/release'].includes(path)){
        const input=await readInput(req);
        const {clientId,session,capture}=input;
        if(!textValue(clientId,160))fail(400,'缺少工作台标识');
        if(path.endsWith('/focus'))fnHotkey.focus(clientId);
        else if(path.endsWith('/enable'))fnHotkey.enable(clientId);
        else if(!textValue(session,160))fail(400,'缺少工作台连接');
        else if(path.endsWith('/press')){
          if(!['down','up'].includes(input.phase)||!Number.isSafeInteger(input.sequence)||input.sequence<1)
            fail(400,'缺少有效的按键阶段或序号');
          fnHotkey.press(clientId,session,input.phase,input.sequence);
        }
        else if(!textValue(capture,160))fail(400,'缺少拾音标识');
        else if(path.endsWith('/release'))fnHotkey.release(clientId,session,capture);
        else if(!fnHotkey.claim(clientId,session,capture,input.fn===true))fail(409,'拾音按键已松开、连接已失效，或另一个工作台正在拾音。');
        return json(res,200,{ok:true});
      }
      if(req.method==='GET' && path==='/api/events'){
        const client=url.searchParams.get('clientId')||'';
        const old=disconnectTimers.get(client);
        if(old)clearTimeout(old);
        disconnectTimers.delete(client);
        if(client){pages.add(client);engine.connect?.(client);}
        res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','connection':'keep-alive'});
        res.write('retry: 1200\nevent: state\ndata: '+JSON.stringify(forPage(snapshot(),client))+'\n\n');
        streams.set(res,client);
        const release=url.searchParams.get('fn')==='1' && client ? fnHotkey.attach(client,(name,value)=>{
          if(!res.destroyed)res.write('event: '+name+'\ndata: '+value+'\n\n');
        }) : undefined;
        const keep=setInterval(()=>res.write(': alive\n\n'),15_000);
        res.on('close',()=>{
          clearInterval(keep);streams.delete(res);release?.();
          if(!closed && pages.has(client) && ![...streams.values()].includes(client)){
            const timer=setTimeout(()=>{
              disconnectTimers.delete(client);
              void disconnected(client,true).catch(()=>{});
            },5_000);
            timer.unref();disconnectTimers.set(client,timer);
          }
        });
        return;
      }
      if(path.startsWith('/api/')){
        if(!['/api/message','/api/action','/api/guard','/api/disconnect'].includes(path)) fail(404,'未找到接口');
        if(req.method!=='POST') fail(405,'此接口需要提交操作');
        const input=await readInput(req);
        if(path==='/api/message'){
          if(!textValue(input.text,8000)||!textValue(input.id,160)) fail(400,'发言需要唯一编号，内容最多 8000 字');
          await deliver({...input,text:input.text.trim()});
        } else if(path==='/api/action'){
          if(!actions.has(input.type)) fail(400,'动作无效');
          const blocked=workingInputs>0 || Boolean(inbox?.hasPending()) || [...guards.values()].some(g=>g.active);
          if(['confirmSpoken','confirmDraft','confirmPreparedSend','requestSend','clearConversation','newSession','selectSession','archiveSession','unarchiveSession','renameSession'].includes(input.type))input.blocked=blocked;
          if(input.type==='approve' && blocked)
            fail(409,'请先完成或丢弃当前发言，再确认发送邮件');
          await engine.act(input);
        } else if(path==='/api/guard'){
          if(!textValue(input.clientId,160) || typeof input.active!=='boolean') fail(400,'语音输入状态无效');
          const last=guards.get(input.clientId)?.sequence??-1;
          const sequence=input.sequence??(last+1);
          if(!Number.isSafeInteger(sequence)) fail(400,'输入事件序号无效');
          if(sequence>last) {
            guards.set(input.clientId,{sequence,active:input.active});
            await engine.act({type:'guard',active:input.active,connectionId:input.clientId});
          }
        } else {
          if(!textValue(input.clientId,160)) fail(400,'缺少页面连接标识');
          if(input.leaving===true||!input.sendContextId||input.sendContextId===engine.sendContextFor?.(input.clientId))
            await disconnected(input.clientId,input.leaving===true);
        }
        publish();
        return json(res,200,{state:forPage(snapshot(),input.clientId)});
      }
      if(req.method!=='GET' && req.method!=='HEAD') fail(405,'仅支持读取页面');
      const name=path==='/'?'index.html':path.slice(1);
      const suffix=name.split('.').at(-1)||'';
      if(!/^[\w-]+\.[\w]+$/.test(name)||!types[suffix]) fail(404,'未找到页面');
      let bytes:Buffer;
      try{bytes=await readFile(fileURLToPath(new URL(name,files)));}catch{fail(404,'未找到文件');}
      res.writeHead(200,{'content-type':types[suffix]+'; charset=utf-8','cache-control':'no-cache'});
      res.end(req.method==='HEAD'?undefined:bytes);
    }catch(err:any){
      if(res.headersSent){if(!res.writableEnded)res.end();return;}
      const code=Number(err.status||err.statusCode)||500;
      const safe=code<500 && code>=400?String(err.message):'这一步暂时无法完成，请查看任务状态后重试';
      json(res,code>=400&&code<=599?code:500,{error:safe});
    }
  });
  function close(){
    closed=true;
    for(const timer of disconnectTimers.values())clearTimeout(timer);
    for(const res of streams.keys())res.end();
    server.closeAllConnections();
    return new Promise<void>(resolve=>server.close(()=>resolve()));
  }
  return {server,publish,close,recover:async()=>{for(const input of inbox?.unfinished()??[])await deliver(input);}};
}
