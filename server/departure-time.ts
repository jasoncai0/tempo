// Convert the explicitly stated arrival deadline and durations to minutes. An
// unsupported or ambiguous utterance stays on the normal conversation route.
export type DeparturePlan={arrival:number;travel:number;buffer:number}
const numbers='[0-9零〇一二两三四五六七八九十百]+'
const digits='零一二三四五六七八九'
function number(value:string) {
  if(/^\d+$/.test(value))return Number(value)
  let total=0,unit=0
  for(const ch of value.replace(/两/g,'二').replace(/〇/g,'零')) {
    if(ch==='十'||ch==='百'){total+=(unit||1)*(ch==='十'?10:100);unit=0}
    else unit=unit*10+digits.indexOf(ch)
  }
  return total+unit
}
const clockPattern=new RegExp('(?:(凌晨|早上|上午|中午|下午|晚上|傍晚)\\s*)?('+numbers+')(?:(?:点|时)(?:钟)?(?:(半|一刻|三刻)|('+numbers+')(?:分)?)?|[:：](\\d{1,2}))','g')
function clock(text:string) {
  const matches=[...text.matchAll(clockPattern)]
  if(matches.length!==1)return
  const [,period,hour,part,minute,colonMinute]=matches[0]
  let h=number(hour)
  const m=part==='半'?30:part==='一刻'?15:part==='三刻'?45:number(minute||colonMinute||'0')
  if(h>23||m>59)return
  if(period && /下午|晚上|傍晚/.test(period) && h<12)h+=12
  if(period==='中午' && h>0 && h<11)h+=12
  if((period==='凌晨'||period==='晚上') && h===12)h=0
  return h*60+m
}

const durationPattern=new RegExp('半(?:个)?小时|('+numbers+')(?:个)?小时(?:半|(?:零|又)?('+numbers+')分钟)?|('+numbers+')(分钟|刻钟)','g')
const travelWords=/路上|路程|车程|行程|途中|通勤|乘车|坐车|开车|步行|骑车|坐地铁|搭车|路途/
const bufferWords=/提前|早到|预留|留出|留足|缓冲/
const departureAsk=/(?:几[点时]|何时|什么时候|多早|最[晚迟早])[^。？!?，,]{0,10}(?:出门|出发|动身|启程)|(?:出门|出发|动身|启程)(?:时[间刻])?(?:应[该当]|是|选在|定在)?(?:几[点时]|何时|什么时候)|(?:计算|推算|倒推).{0,6}出发时间/
const taskInstruction=/起草|邮件|短信|替我发|帮我写|拟一封/
const uncertain=/(?:[\d一二两三四五六七八九十]+\s*(?:到|至|[-~～])\s*[\d一二两三四五六七八九十]+\s*(?:分钟|小时))|大约|左右|至少|或者|取决于/

export function departurePlan(raw:string,previous:()=>DeparturePlan|undefined):DeparturePlan|undefined {
  raw=raw.replace(/\s/g,'')
  if(taskInstruction.test(raw)||uncertain.test(raw)||!travelWords.test(raw)&&!bufferWords.test(raw))return
  const arrival=clock(raw)
  const fresh=arrival!==undefined && departureAsk.test(raw) && /到|抵达|赶上|开始/.test(raw)
  const follow=arrival===undefined && /如果|其余|不变|照旧|改[为成]|增加|减少|多花|少花|多用|少用|缩短|延长/.test(raw)
  const prior=!fresh && follow ? previous():undefined
  if(!fresh&&!prior)return
  const plan:DeparturePlan=prior?{...prior}:{arrival:arrival!,travel:NaN,buffer:0}
  const seen=new Set<string>()
  let start=0
  for(const match of raw.matchAll(durationPattern)) {
    const prefix=raw.slice(start,match.index)
    start=match.index+match[0].length
    const buffer=bufferWords.test(prefix),travel=travelWords.test(prefix)
    if(buffer===travel)return
    const kind=buffer?'buffer':'travel'
    if(seen.has(kind))return
    seen.add(kind)
    let amount=30
    if(match[1])amount=number(match[1])*60+(match[0].endsWith('半')?30:number(match[2]||'0'))
    else if(match[3])amount=number(match[3])*(match[4]==='刻钟'?15:1)
    if(prior && /少花|少用|减少|缩短/.test(prefix))plan[kind]-=amount
    else if(prior && /多花|多用|增加|延长/.test(prefix))plan[kind]+=amount
    else plan[kind]=amount
  }
  if(seen.size&&Number.isFinite(plan.travel)&&plan.travel>=0&&plan.buffer>=0&&plan.travel+plan.buffer<=1440)return plan
}

export function departureReply(plan:DeparturePlan) {
  const clockText=(minutes:number)=>[Math.floor(minutes/60),minutes%60].map(n=>String(n).padStart(2,'0')).join(':')
  const result=plan.arrival-plan.travel-plan.buffer
  const departure=(result<0?'前一天 ':'')+clockText((result+1440)%1440)
  return '最晚 '+departure+' 出发。按 '+clockText(plan.arrival)+' 的到达时限倒推，路上需要 '+plan.travel+' 分钟'+(plan.buffer?'，另留 '+plan.buffer+' 分钟提前到场':'')+'。'
}
