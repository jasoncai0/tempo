import {createHash, randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import type {IncomingMessage, ServerResponse} from 'node:http';
import type {DatabaseSync} from 'node:sqlite';
import {catalog, runCase} from './eval-cases.ts';
import type {CaseOptions, Check, Evidence} from './eval-fixture.ts';
import {fail, json, readInput} from './http.ts';
import {createDecisionModel} from './model.ts';

type Mode = 'live'|'baseline';
type Decide = NonNullable<CaseOptions['decide']>;
type Observation = {checks:Check[]; evidence:Evidence[]};
type Options = {
  db:DatabaseSync;
  createModel?:()=>Decide;
  modelName?:string;
  liveAvailable?:boolean;
  caseTimeoutMs?:number;
  executeCase?:(id:string,options:CaseOptions)=>Promise<Observation>;
};
const suiteVersion='1.6.0';
const buildHash=createHash('sha256');
for(const file of [
  'engine.ts','engine-store.ts','engine-skill.ts','calendar.ts','draft-presentation.ts','departure-time.ts','delivery-status.ts',
  'send-permission.ts','clarification.ts','spoken-cards.ts','draft-content.ts','model.ts','http.ts','inbox.ts','dispatch.ts',
  'eval-cases.ts','eval-fixture.ts','evaluation.ts','voice.ts','fn-hotkey.ts','../native/fn-hotkey.c',
  '../public/app.js','../public/draft-view.js','../public/fn-hotkey.js','../public/pcm-player.js','../public/ui-state.js',
  '../public/ui-view.js','../public/voice-inbox.js','../public/voice-audio.js','../public/voice.js','../public/voice-worklet.js',
  '../public/index.html'
]) {
  buildHash.update(file).update(readFileSync(new URL(file,import.meta.url)));
}
const build=buildHash.digest('hex').slice(0,12);
const stamp=()=>new Date().toISOString();
const errorMessage=(error:unknown)=>error instanceof Error?error.message:String(error);

function grade(checks:Check[]) {
  if(!Array.isArray(checks)||checks.length===0||checks.some(c=>!Number.isFinite(c.weight)||c.weight<=0||typeof c.passed!=='boolean')) {
    throw new Error('用例未提供有效的评分项或权重');
  }
  const total=checks.reduce((sum,c)=>sum+c.weight,0);
  const earned=checks.reduce((sum,c)=>sum+(c.passed?c.weight:0),0);
  const criticalFailure=checks.some(c=>c.critical&&!c.passed);
  const score=Math.min(Math.round(100*earned/total),criticalFailure?59:100);
  return {score,criticalFailure,status:score>=80&&!criticalFailure?'passed':'failed'};
}

function ownerIsAlive(pid:number) {
  try { process.kill(pid,0);return true; }
  catch(error:any) { return error.code!=='ESRCH'; }
}

export function createEvaluation({db, createModel=createDecisionModel, modelName=process.env.VIKI_MODEL||'gpt-4.1-mini',
  liveAvailable=Boolean(process.env.OPENAI_API_KEY),caseTimeoutMs=240_000,executeCase=runCase}:Options) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS eval_runs (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, modelName TEXT NOT NULL, version TEXT NOT NULL,
      status TEXT NOT NULL, startedAt TEXT NOT NULL, endedAt TEXT, ownerPid INTEGER NOT NULL, error TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS eval_one_active_run ON eval_runs((1)) WHERE status IN ('queued','running');
    CREATE TABLE IF NOT EXISTS eval_results (
      runId TEXT NOT NULL REFERENCES eval_runs(id), caseId TEXT NOT NULL, position INTEGER NOT NULL,
      title TEXT NOT NULL, category TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', score INTEGER,
      criticalFailure INTEGER NOT NULL DEFAULT 0, checks TEXT NOT NULL DEFAULT '[]', evidence TEXT NOT NULL DEFAULT '[]',
      durationMs INTEGER, error TEXT, PRIMARY KEY(runId,caseId)
    );`);
  if(!db.prepare('PRAGMA table_info(eval_runs)').all().some(c=>c.name==='build'))db.exec('ALTER TABLE eval_runs ADD COLUMN build TEXT');
  const summary=`SELECT r.id,r.mode,r.modelName,r.version,r.build,r.status,r.startedAt,r.endedAt,r.error,
    COUNT(c.caseId) AS total,
    SUM(c.status IN ('passed','failed','error')) AS finished, SUM(c.status='passed') AS passed,
    SUM(c.criticalFailure) AS criticalFailures,
    CASE WHEN r.status='completed' THEN AVG(c.score) END AS score
    FROM eval_runs r JOIN eval_results c ON c.runId=r.id`;
  const byId=db.prepare(summary+' WHERE r.id=? GROUP BY r.id');
  const history=db.prepare(summary+' GROUP BY r.id ORDER BY r.rowid DESC');
  const details=db.prepare(`SELECT caseId,title,category,status,score,durationMs,error,checks,evidence
    FROM eval_results WHERE runId=? ORDER BY position`);
  const writeResult=db.prepare(`UPDATE eval_results SET status=?,score=?,criticalFailure=?,checks=?,evidence=?,durationMs=?,error=?
    WHERE runId=? AND caseId=?`);
  const caseById=new Map(catalog.map(c=>[c.id,c]));
  let active:{id:string; controller:AbortController}|undefined;
  let closed=false;

  function transaction<T>(action:()=>T):T {
    db.exec('BEGIN IMMEDIATE');
    try { const value=action();db.exec('COMMIT');return value; }
    catch (error) { db.exec('ROLLBACK');throw error; }
  }
  function stopRun(id:string,status:'interrupted'|'error',reason:string) {
    db.prepare(`UPDATE eval_runs SET status=?,endedAt=?,error=? WHERE id=? AND status IN ('queued','running')`).run(status,stamp(),reason,id);
    db.prepare(`UPDATE eval_results SET status='interrupted',error=? WHERE runId=? AND status IN ('pending','running')`).run(reason,id);
  }
  function recoverAbandoned() {
    const row=db.prepare("SELECT id,ownerPid FROM eval_runs WHERE status IN ('queued','running')").get();
    if(row&&!ownerIsAlive(Number(row.ownerPid)))stopRun(String(row.id),'interrupted','上次服务在评测完成前退出');
  }
  transaction(recoverAbandoned);

  function detail(id:string) {
    const run=byId.get(id);
    if(!run)fail(404,'找不到这次评测');
    return {...run,results:details.all(id).map(r=>({...r,checks:JSON.parse(String(r.checks)),evidence:JSON.parse(String(r.evidence))}))};
  }

  async function measure(id:string,mode:Mode,getModel:()=>Decide,runSignal:AbortSignal) {
    const started=Date.now();
    const deadline=new AbortController();
    const signal=AbortSignal.any([deadline.signal,runSignal]);
    const timer=setTimeout(()=>deadline.abort(new Error('单个用例执行超时')),caseTimeoutMs);
    const modelCalls:string[]=[];
    const modelErrors:string[]=[];
    const decide:Decide=async request=>{
      signal.throwIfAborted();
      const callSignal=request.signal?AbortSignal.any([request.signal,signal]):signal;
      const index=modelCalls.push(request.kind+' · 等待模型响应')-1;
      try {
        const response=await getModel()({...request,signal:callSignal});
        modelCalls[index]=request.kind+' · 模型已返回';
        return response;
      } catch(error) {
        const message=errorMessage(error);
        modelCalls[index]=request.kind+' · '+message;
        modelErrors.push(message);
        throw error;
      }
    };
    const aborted=Promise.withResolvers<never>();
    const onAbort=()=>aborted.reject(signal.reason);
    signal.addEventListener('abort',onAbort,{once:true});
    let checks:Check[]=[],evidence:Evidence[]=[],error:string|null=null;
    let score=0,status='error',criticalFailure=false;
    try {
      signal.throwIfAborted();
      const result=await Promise.race([executeCase(id,{decide:mode==='live'?decide:undefined,signal}),aborted.promise]);
      checks=result.checks;
      evidence=result.evidence;
      ({score,status,criticalFailure}=grade(checks));
    } catch(failure) {
      if(Array.isArray((failure as {evidence?:Evidence[]})?.evidence))evidence=(failure as {evidence:Evidence[]}).evidence;
      error=errorMessage(failure);
    } finally {
      signal.removeEventListener('abort',onAbort);
      clearTimeout(timer);
      deadline.abort();
    }
    if(mode==='live') {
      evidence=[...evidence,{kind:'model',label:'模型调用轨迹',text:modelCalls.join('\n')||'此用例未发起模型请求'}];
      if(modelErrors.length)error=[error,...new Set(modelErrors)].filter(Boolean).join('；');
    }
    if(error!==null) {
      score=0;status='error';
      evidence=[...evidence,{kind:'error',label:'执行错误',text:error}];
    }
    return {checks,evidence,score,status,criticalFailure,error,durationMs:Date.now()-started};
  }

  async function execute(id:string,mode:Mode,ids:string[],signal:AbortSignal) {
    if(signal.aborted)return;
    let model:Decide|undefined;
    const getModel=()=>model??=createModel();
    try {
      db.prepare("UPDATE eval_runs SET status='running' WHERE id=?").run(id);
      for(const caseId of ids) {
        db.prepare("UPDATE eval_results SET status='running' WHERE runId=? AND caseId=?").run(id,caseId);
        const result=await measure(caseId,mode,getModel,signal);
        if(signal.aborted)return;
        writeResult.run(result.status,result.score,Number(result.criticalFailure),JSON.stringify(result.checks),
          JSON.stringify(result.evidence),result.durationMs,result.error,id,caseId);
      }
      db.prepare("UPDATE eval_runs SET status='completed',endedAt=? WHERE id=?").run(stamp(),id);
    } catch(error) {
      if(!signal.aborted)transaction(()=>stopRun(id,'error',errorMessage(error)));
    } finally {
      if(active?.id===id)active=undefined;
    }
  }

  function start(input:Record<string,unknown>) {
    if(closed)fail(409,'评测服务正在关闭');
    const mode=input.mode;
    if(mode!=='baseline'&&mode!=='live')fail(400,'请选择规则基线或真实模型');
    if(mode==='live'&&!liveAvailable)fail(409,'请先为服务配置模型密钥');
    const ids=input.caseIds===undefined?[...caseById.keys()]:input.caseIds;
    if(!Array.isArray(ids)||!ids.length||ids.some(id=>typeof id!=='string'||!caseById.has(id))||new Set(ids).size!==ids.length) {
      fail(400,'请选择有效用例，且每个用例只能选择一次');
    }
    const id=randomUUID();
    transaction(()=>{
      recoverAbandoned();
      if(db.prepare("SELECT 1 FROM eval_runs WHERE status IN ('queued','running')").get())fail(409,'已有评测正在运行');
      db.prepare(`INSERT INTO eval_runs(id,mode,modelName,version,build,status,startedAt,ownerPid) VALUES(?,?,?,?,?,'queued',?,?)`)
        .run(id,mode,mode==='live'?modelName:'规则基线',suiteVersion,build,stamp(),process.pid);
      const insert=db.prepare('INSERT INTO eval_results(runId,caseId,position,title,category) VALUES(?,?,?,?,?)');
      ids.forEach((caseId,index)=>{
        const c=caseById.get(caseId)!;
        insert.run(id,c.id,index,c.title,c.category);
      });
    });
    const controller=new AbortController();
    active={id,controller};
    setImmediate(()=>{void execute(id,mode,ids,controller.signal);});
    return byId.get(id);
  }

  async function handle(req:IncomingMessage,res:ServerResponse,path:string) {
    if(path==='/api/eval/catalog') {
      if(req.method!=='GET')fail(405,'请使用 GET 读取用例目录');
      return json(res,200,{cases:catalog,liveAvailable,modelName});
    }
    if(path==='/api/eval/runs') {
      if(req.method==='GET')return json(res,200,{runs:history.all()});
      if(req.method==='POST')return json(res,202,{run:start(await readInput(req))});
      fail(405,'请使用 GET 读取历史或 POST 新建评测');
    }
    const match=/^\/api\/eval\/runs\/([^/]+)$/.exec(path);
    if(!match)fail(404,'找不到这个评测接口');
    if(req.method!=='GET')fail(405,'请使用 GET 读取评测结果');
    return json(res,200,{run:detail(match[1])});
  }
  function close() {
    closed=true;
    if(!active)return;
    const {id,controller}=active;
    active=undefined;
    controller.abort(new Error('服务关闭，评测已中断'));
    transaction(()=>stopRun(id,'interrupted','服务关闭，评测已中断'));
  }
  return {handle,close};
}
