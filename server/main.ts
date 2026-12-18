import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:http';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createEngine} from './engine.ts';
import {createInbox} from './inbox.ts';
import {createDecisionModel} from './model.ts';
import {createDemoHttp} from './http.ts';
import {createFnHotkey} from './fn-hotkey.ts';
import {handleVoice} from './voice.ts';
import {evaluationPort, startEvaluationServer} from './eval-main.ts';
import {openTempoStore} from './tempo-store.ts';
import {createProviderRegistry} from './tempo-providers.ts';
import {createTempoIndexer} from './tempo-indexer.ts';
import {createTempoService} from './tempo-service.ts';
import {createTempoHttp} from './tempo-api.ts';
import {createWorkspaceFiles,resolveWorkspaceDirectory} from './workspace-files.ts';
import {createWorkspaceDrafts} from './workspace-drafts.ts';
import {createTracer,openTraceStore,tracedLlmProvider,tracedSttProvider,tracedTtsProvider} from './trace.ts';
import {execFile} from 'node:child_process';

function desktopNotifier(){
  if(process.env.TEMPO_MACOS_NOTIFICATIONS!=='1' || process.platform!=='darwin') return ()=>{};
  return async (reminder:{message:string}) => {
    const escape=(value:string)=>value.replace(/\\/g,'\\\\').replace(/"/g,'\\"').replace(/[\r\n]+/g,' ');
    const body=escape(reminder.message.slice(0,200));
    await new Promise<void>(resolve=>execFile('osascript',['-e',`display notification "${body}" with title "时伴提醒"`],()=>resolve()));
  };
}

function integer(value:string|undefined, fallback:number, min:number, max:number){
  if(!value)return fallback;
  const n=Number(value);
  if(!Number.isInteger(n)||n<min||n>max)throw new Error('端口或模拟步骤耗时超出范围');
  return n;
}
export async function startDemo({systemHotkey=false}={}){
  // Reserve the port before opening the user's database. A second launch must
  // not invalidate approvals or start recovery in the running demo.
  const server=createServer();
  const port=integer(process.env.PORT,4317,0,65535);
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(port,'127.0.0.1',()=>{server.off('error',reject);resolve();});
  });
  let opened:DatabaseSync | undefined;
  try {
    const file = process.env.VIKI_DB || fileURLToPath(new URL('../data/viki.sqlite', import.meta.url));
    if (file !== ':memory:') mkdirSync(dirname(resolve(file)), {recursive:true, mode:0o700});
    const db = new DatabaseSync(file, {allowExtension:true});
    opened = db;
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000');
    const providers = createProviderRegistry(process.env);
    const inbox = createInbox(db);
    const delayMs = integer(process.env.VIKI_STEP_MS, 2800, 0, 120000);
    let publish = () => {};
    const traces = openTraceStore(db, {onChange:()=>publish()});
    const tracer = createTracer(traces);
    const tracedProviders = {
      ...providers,
      llm:tracedLlmProvider(providers.llm, tracer),
      stt:tracedSttProvider(providers.stt, tracer),
      tts:tracedTtsProvider(providers.tts, tracer),
    };
    const decide = createDecisionModel({provider:tracedProviders.llm});
    const ephemeralWorkspace = !process.env.TEMPO_WORKSPACE_DIR && file === ':memory:';
    const workspaceDirectory = ephemeralWorkspace
      ? mkdtempSync(join(tmpdir(), 'tempo-workspace-'))
      : resolveWorkspaceDirectory();
    const workspaceFiles = createWorkspaceFiles(workspaceDirectory);
    let syncWorkspace = () => {};
    const tempo = openTempoStore(db, {vectorDimension: tracedProviders.embedding.dimension});
    const engine = createEngine({db, decide, llm:tracedProviders.llm, emit:() => {publish(); syncWorkspace();}, delayMs, trace:tracer, calendarEvents: (startAt, endAt) => tempo.calendar.conflicts(startAt, endAt), freeSlots: (startMs, endMs, durationMinutes, workStart, workEnd, expand) => tempo.calendar.freeSlots(startMs, endMs, durationMinutes, workStart, workEnd, expand)});
    const indexer = createTempoIndexer(tempo, tracedProviders.embedding);
    const tempoService = createTempoService({store:tempo,embedder:tracedProviders.embedding,indexer,llm:tracedProviders.llm,trace:tracer});
    const scheduler = tempoService.scheduler({
      notify: desktopNotifier(),
      intervalMs: integer(process.env.TEMPO_SCHEDULER_MS, 15000, 1000, 3600000),
      calendarEvents: () => engine.snapshot().calendarEvents
    });
    const workspaceDrafts = createWorkspaceDrafts({files: workspaceFiles, db, tempo});
    const workspace = {
      ...workspaceFiles,
      sync: () => workspaceDrafts.sync(),
      schedule: () => workspaceDrafts.schedule()
    };
    const tempoHttp = createTempoHttp(tempoService, tracedProviders, {scheduler, workspace});
    const http = createDemoHttp({
      engine, inbox, tempo:tempoHttp, server,
      handleVoice:(req,res,path)=>handleVoice(req,res,path,{providers:tracedProviders,trace:tracer}),
      fnHotkey:systemHotkey?createFnHotkey():undefined,
      runtime:()=>({
        ...decide.status(),
        voiceConfigured:tracedProviders.stt.available,
        providers:tracedProviders.describe(),
        evaluationPort:evaluationPort(),
        tempo:true
      })
    });
    publish = http.publish;
    syncWorkspace = () => workspaceDrafts.schedule();
    await workspaceDrafts.sync().catch(error => console.error('历史草稿初始化失败：' + error.message));
    scheduler.start();
    const address = http.server.address();
    console.log('时伴（Tempo）已启动：http://127.0.0.1:' + (typeof address === 'object' ? address?.port : port) + '/');
    console.log('历史草稿目录：' + workspaceDirectory);
    void http.recover().catch(() => console.error('仍有待恢复的发言，请在页面核对任务状态'));
    async function stop() {
      syncWorkspace = () => {};
      scheduler.stop();
      await workspaceDrafts.sync().catch(() => {});
      await workspaceDrafts.stop();
      await http.close();
      engine.close();
      db.close();
      if (ephemeralWorkspace) rmSync(workspaceDirectory, {recursive: true, force: true});
    }
    return {...http, db, engine, tempo, tempoService, providers:tracedProviders, scheduler, workspaceFiles, workspaceDrafts, workspaceDirectory, traces, stop};
  } catch(error) {
    opened?.close();
    server.close();
    throw error;
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  startDemo({systemHotkey:true}).then(async app=>{
    let review:Awaited<ReturnType<typeof startEvaluationServer>> | undefined;
    const address=app.server.address();
    try {
      review=await startEvaluationServer({assistantPort:typeof address==='object' ? address!.port : undefined});
      console.log('评测后台 http://127.0.0.1:'+review.port+'/eval');
    } catch(error:any) {
      const reused=error.code==='EADDRINUSE' && await fetch('http://127.0.0.1:'+evaluationPort()+'/api/health',{signal:AbortSignal.timeout(1200)})
        .then(r=>r.json()).then(data=>data.app==='viki-eval').catch(()=>false);
      if(!reused)console.error('评测后台启动失败：'+error.message);
    }
    let closing=false;
    async function stop(){if(!closing){closing=true;await review?.stop();await app.stop();process.exit(0);}}
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
  }).catch(e=>{console.error(e.code==='EADDRINUSE'?'端口已被使用，请打开已有的时伴页面或通过 PORT 配置其他端口。':'时伴启动失败：'+e.message);process.exitCode=1;});
}
