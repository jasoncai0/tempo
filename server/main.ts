import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:http';
import {mkdirSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createEngine} from './engine.ts';
import {createInbox} from './inbox.ts';
import {createDecisionModel} from './model.ts';
import {createDemoHttp} from './http.ts';
import {createFnHotkey} from './fn-hotkey.ts';
import {handleVoice} from './voice.ts';
import {evaluationPort, startEvaluationServer} from './eval-main.ts';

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
    const db = new DatabaseSync(file);
    opened = db;
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000');
    const decide = createDecisionModel();
    const inbox = createInbox(db);
    const delayMs = integer(process.env.VIKI_STEP_MS, 2800, 0, 120000);
    let publish = () => {};
    const engine = createEngine({db, decide, emit:() => publish(), delayMs});
    const http = createDemoHttp({engine, inbox, handleVoice, server, fnHotkey:systemHotkey?createFnHotkey():undefined, runtime:()=>({...decide.status(),evaluationPort:evaluationPort()})});
    publish = http.publish;
    const address = http.server.address();
    console.log('Viki 已启动：http://127.0.0.1:' + (typeof address === 'object' ? address?.port : port));
    void http.recover().catch(() => console.error('仍有待恢复的发言，请在页面核对任务状态'));
    async function stop() {
      await http.close();
      engine.close();
      db.close();
    }
    return {...http, db, engine, stop};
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
  }).catch(e=>{console.error(e.code==='EADDRINUSE'?'端口已被使用，请打开已有的 Viki 页面或通过 PORT 配置其他端口。':'Viki 启动失败：'+e.message);process.exitCode=1;});
}
