import {createServer} from 'node:http'
import {DatabaseSync} from 'node:sqlite'
import {mkdirSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {dirname,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {createEvaluation} from './evaluation.ts'
import {createDecisionModel} from './model.ts'
import {fail,json,localRequestURL} from './http.ts'
import {createProviderRegistry, type LlmProvider} from './tempo-providers.ts'

const pages = new Map([
  ['/', 'eval.html'], ['/eval', 'eval.html'], ['/eval.html', 'eval.html'],
  ['/eval.js', 'eval.js'], ['/ui-view.js', 'ui-view.js'], ['/eval.css', 'eval.css'], ['/style.css', 'style.css']
])
export function evaluationPort() {
  const port = Number(process.env.VIKI_EVAL_PORT || 4318)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('评测端口无效')
  return port
}
export async function startEvaluationServer({
  port=evaluationPort(), assistantPort=Number(process.env.PORT || 4317),
  dbFile=process.env.VIKI_EVAL_DB || fileURLToPath(new URL('../data/viki-evaluations.sqlite',import.meta.url)),
  apiKey, provider
}:{port?:number; assistantPort?:number; dbFile?:string; apiKey?:string; provider?:LlmProvider}={}) {
  const server=createServer()
  // Only the process owning the listener may open and recover its evaluation ledger.
  await new Promise<void>((ok,bad)=>{
    server.once('error',bad)
    server.listen(port,'127.0.0.1',()=>{server.off('error',bad);ok()})
  })
  let db:DatabaseSync | undefined
  try {
    if(dbFile!==':memory:') mkdirSync(dirname(resolve(dbFile)),{recursive:true,mode:0o700})
    db=new DatabaseSync(dbFile)
    db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON')
    // 显式传入 apiKey 时保留旧 OpenAI 入口；否则跟随服务端 Provider 配置，
    // 这样 DeepSeek/火山等供应商也能真实执行 live 评测。
    const configuredProvider=provider ?? (apiKey===undefined ? createProviderRegistry(process.env).llm : undefined)
    const modelName=configuredProvider?.model || process.env.VIKI_MODEL || 'gpt-4.1-mini'
    const evaluation=createEvaluation({
      db,
      createModel:()=>createDecisionModel(configuredProvider ? {provider:configuredProvider} : {apiKey,model:modelName}),
      modelName,
      liveAvailable:configuredProvider ? configuredProvider.available : Boolean(apiKey)
    })
    server.on('request',async(req,res)=>{
      res.setHeader('X-Content-Type-Options','nosniff')
      res.setHeader('X-Frame-Options','DENY')
      res.setHeader('Referrer-Policy','no-referrer')
      try {
        const path=localRequestURL(req).pathname
        if(path.startsWith('/api/eval/')) return await evaluation.handle(req,res,path)
        if(req.method!=='GET' && req.method!=='HEAD') fail(405,'此入口仅支持读取')
        if(path==='/api/health') return json(res,200,{ok:true,app:'viki-eval'})
        if(path==='/assistant') {
          res.writeHead(302,{Location:'http://127.0.0.1:'+assistantPort+'/'});res.end();return
        }
        const file=pages.get(path)
        if(!file)fail(404,'未找到页面')
        const bytes=await readFile(new URL('../public/'+file,import.meta.url))
        const type=file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'text/javascript'
        res.writeHead(200,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-cache'})
        res.end(req.method==='HEAD'?undefined:bytes)
      } catch(err:any) {
        if(res.headersSent) return res.end()
        const code=Number(err.status || err.statusCode) || 500
        json(res,code,{error:code<500?err.message:'评测服务暂时无法完成请求'})
      }
    })
    const address=server.address()
    return {port:typeof address==='object'?address!.port:port,async stop(){
      evaluation.close()
      const closing=new Promise<void>(done=>server.close(()=>done()))
      server.closeAllConnections()
      await closing
      db!.close()
    }}
  } catch(error) {db?.close();server.close();throw error}
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  startEvaluationServer().then(app=>{
    console.log('时伴评测后台已启动 http://127.0.0.1:'+app.port+'/eval')
    let closing=false
    async function stop(){if(!closing){closing=true;await app.stop();process.exit(0)}}
    process.once('SIGINT',stop);process.once('SIGTERM',stop)
  }).catch(e=>{console.error(e.code==='EADDRINUSE'?'评测端口已被占用。':'评测服务启动失败：'+e.message);process.exitCode=1})
}
