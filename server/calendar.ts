const zone='Asia/Shanghai'
const dayMs=86400000
const shanghaiDate=new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'})
const shanghaiTime=new Intl.DateTimeFormat('en-GB',{timeZone:zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
const numbers='[0-9零〇一二两三四五六七八九十百]+'
const dates=/(?:\d{4}年)?\d{1,2}月\d{1,2}(?:日|号)|\d{4}[-/]\d{1,2}[-/]\d{1,2}|今天|明天|后天|(?:下|本|这)(?:个)?(?:周|星期|礼拜)[一二三四五六日天1-7]/g
const clocks=new RegExp('(?:(凌晨|早上|上午|中午|下午|晚上|傍晚)\\s*)?('+numbers+')(?:(?:点|时)(?:钟)?(?:(半|一刻|三刻)|('+numbers+')(?:分)?)?|[:：](\\d{1,2}))','g')
const amounts='(?:[-−]?\\d+(?:\\.\\d+)?|'+numbers+')'
const durations=new RegExp('(?:(?:持续|时长|用时|历时|共|开)\\s*(?:是|为|[:：])?\\s*)?(半(?:个)?小时|('+amounts+')(?:个)?(半)?小时(?:半|(?:零|又)?('+amounts+')分钟)?|('+amounts+')(?:分钟|刻钟))','g')

type Clock={minute:number;ambiguous:boolean}
type Field='date'|'time'|'period'|'end'|'title'|'zone'
export type CalendarPlan={action:'add'|'query'|'recommend';title?:string;description?:string;date?:string;start?:Clock;end?:Clock;duration?:number;period?:string;startChoices?:string[];foreignZone?:boolean}
export type CalendarGuardEvent={id?:string;title:string;description?:string;startAt:string;endAt:string}
export type CalendarFreeSlot={startAt:string;endAt:string}
export type CalendarGuardResult=
  |{status:'ok';startAt:string;endAt:string}
  |{status:'invalid';reason:string}
  |{status:'past';startAt:string;endAt:string}
  |{status:'duplicate';event:CalendarGuardEvent;startAt:string;endAt:string}
  |{status:'conflict';conflicts:CalendarGuardEvent[];startAt:string;endAt:string}
function numeric(raw:string){
  if(/^[-−]?\d+(?:\.\d+)?$/.test(raw))return Number(raw.replace('−','-'))
  const digits='零一二三四五六七八九';let result=0,part=0
  for(const ch of raw.replace(/两/g,'二').replace(/〇/g,'零')){
    if(ch==='十'||ch==='百'){result+=(part||1)*(ch==='十'?10:100);part=0}
    else part=part*10+digits.indexOf(ch)
  }
  return result+part
}
function dateValue(raw:string,now:number){
  const today=shanghaiDate.format(now),base=Date.parse(today+'T00:00:00Z')
  const relative=['今天','明天','后天'].indexOf(raw)
  if(relative>=0)return new Date(base+relative*dayMs).toISOString().slice(0,10)
  const weekday=raw.match(/^(下|本|这)(?:个)?(?:周|星期|礼拜)([一二三四五六日天1-7])$/)
  if(weekday){
    const target=Number(weekday[2])||'一二三四五六日'.indexOf(weekday[2].replace('天','日'))+1
    const current=new Date(base).getUTCDay()||7
    return new Date(base+(target-current+(weekday[1]==='下'?7:0))*dayMs).toISOString().slice(0,10)
  }
  const parts=raw.match(/\d+/g)||[]
  if(parts.length===2)parts.unshift(today.slice(0,4))
  const date=parts.map((p,i)=>p.padStart(i?2:4,'0')).join('-')
  const parsed=Date.parse(date+'T00:00:00Z')
  return Number.isFinite(parsed)&&new Date(parsed).toISOString().slice(0,10)===date?date:''
}
function parseClock(match:RegExpMatchArray,inheritedPeriod?:string):Clock {
  const [,givenPeriod,hour,part,minutes,colon]=match
  const period=givenPeriod||inheritedPeriod
  let h=numeric(hour)
  const m=part==='半'?30:part==='一刻'?15:part==='三刻'?45:numeric(minutes||colon||'0')
  if(h>23||m>59||period&&h>12)return {minute:-1,ambiguous:false}
  if(period){
    if(/下午|晚上|傍晚/.test(period)&&h<12||period==='中午'&&h<8)h+=12
    if(h===12&&/凌晨|晚上/.test(period))h=0
  }
  return {minute:h*60+m,ambiguous:!period&&h>0&&h<=12&&!(colon&&hour.length===2)}
}
function timeLabel(minute:number){return [Math.floor(minute/60),minute%60].map(n=>String(n).padStart(2,'0')).join(':')}
function durationValue(match:RegExpMatchArray){
  if(match[2])return numeric(match[2])*60+(/半/.test(match[1])?30:numeric(match[4]||'0'))
  return match[5]?numeric(match[5])*(match[0].endsWith('刻钟')?15:1):30
}
const localZone=/(?:上海|北京|中国标准|中国)时间|Asia\/Shanghai|(?:UTC|GMT)\+0?8(?::?00)?(?![\d:])/ig
const foreignZone=/(?:[\p{Script=Han}]{1,8}(?:当地|标准|夏令)?时区|(?:纽约|东京|日本|伦敦|英国|洛杉矶|旧金山|加州|太平洋|美国(?:东部|西部|中部)?|美东|美西|欧洲中部|巴黎|悉尼|澳洲|新加坡|首尔|韩国|香港|台湾|当地)(?:当地|标准|夏令)?时间)|(?:America|Asia|Europe|Australia|Pacific|Africa)\/[A-Z_]+|\b(?:UTC|GMT)(?:[+−-]\d{1,2}(?::?\d{2})?)?|\b(?:EST|EDT|PST|PDT|CET|CEST|CST|JST|BST)\b/iu
function temporal(text:string,now:number,plan:CalendarPlan,field?:Field){
  text=text.replace(localZone,' ')
  // An unfamiliar place name followed by ‘时间’ must not be silently treated as Shanghai.
  const unnamedZone=/(?:(?!把|将|在|的|日|个|为|是)\p{Script=Han}){2,12}时间(?=\s*(?:凌晨|早上|上午|中午|下午|晚上|傍晚|\d|[一二三四五六七八九十]))/u
  const zoneMention=foreignZone.test(text)||unnamedZone.test(text)
  text=text.replace(foreignZone,' ').replace(unnamedZone,' ')
  // In ‘十点三十分钟’ the minutes belong to the clock, not to the event duration.
  text=text.replace(new RegExp('(点(?:钟)?|时)('+numbers+')分钟','g'),'$1$2分')
  const day=[...text.matchAll(dates)]
  if(day.length)plan.date=day.length===1?dateValue(day[0][0],now):''
  const lengths=[...text.matchAll(durations)]
  if(lengths.length){plan.duration=lengths.length===1?durationValue(lengths[0]):0;if(field==='end')delete plan.end}
  const rest=text.replace(dates,' ').replace(/(?:下周|这周|本周|下星期|下个月|这个月|周末|某天|(?:周|星期)[一二三四五六日天])(?:的?某一天|的?某天)?/g,' ').replace(durations,' ')
  const times=[...rest.matchAll(clocks)]
  if(times.length){
    delete plan.startChoices
    const first=parseClock(times[0],field==='time'&&numeric(times[0][2])<=12?plan.period:undefined)
    if(field==='end'&&times.length===1){plan.end=first;delete plan.duration}
    else {plan.start=first;if(times.length>=2){
      const between=rest.slice(times[0].index!+times[0][0].length,times[1].index)
      if(times.length===2&&/^\s*(?:或|或者|还是)\s*$/.test(between)){
        plan.startChoices=times.map(t=>{const c=parseClock(t,times[0][1]);return c.ambiguous?t[0]:timeLabel(c.minute)})
        delete plan.start;delete plan.end
      }else plan.end=times.length===2&&/^\s*(?:到|至|[-–—~～])\s*$/.test(between)?parseClock(times[1]):{minute:-1,ambiguous:false}
    }}
  }
  const period=/凌晨|早上|上午|中午|下午|晚上|傍晚/
  if(!times.length&&period.test(rest))plan.period=rest.match(period)![0]
  if(zoneMention){plan.foreignZone=true;if(plan.end&&plan.duration===undefined)plan.duration=0;delete plan.date;delete plan.start;delete plan.end;delete plan.startChoices}
  return {remainder:rest.replace(clocks,' ').replace(period,' ').replace(/\s*(?:到|至|或|或者|还是|[-–—~～])\s*(?=的|[，,。 ]|$)/g,' '),hasTime:times.length>0,hasDate:day.length>0,hasDuration:lengths.length>0}
}
const prefix=/^(?:(?:请|麻烦|帮我|请你|替我|给我|能不能帮我)\s*)*/
const trimTitle=(s:string)=>s.trim().replace(/^[的，,。\s]+|[的，,。！!\s]+$/g,'').replace(/^[《「“](.*)[》」”]$/,'$1').trim()
const nonAction=/写.{0,8}(?:邮件|封信)|发.{0,4}(?:邮件|短信)|正文(?:是|为)|如果|假设|举例|例如|引用|转述|是什么意思|是不是|会不会|怎么样|好不好|是否|有可能|或许|不确定|考虑一下|能否查询|(?:不要|别|不能|无需|不用|不必|取消|删除).{0,20}(?:安排|加入|加到|添加|日程|日历)|[？?]|吗[。！!\s]*$/
export function calendarRequest(raw:string,now:number):CalendarPlan|undefined {
  const text=raw.trim().replace(prefix,'')
  if(/^(?:(?:查一?下|看一?下|查询|查看|看看)\s*)?(?:我(?:的)?)?(?:今天|明天|后天|(?:下|本|这)(?:个)?(?:周|星期|礼拜)[一二三四五六日天1-7]|[\d年月日号\-/]+)?(?:我(?:的)?)?(?:都)?(?:有(?:什么|哪些|几[个项条])|的)?(?:日程|安排|日历)(?:有(?:什么|哪些)(?:安排|日程)?)?[？?。\s]*$/.test(text)){
    const plan:CalendarPlan={action:'query'};temporal(text,now,plan);return plan
  }
  if(nonAction.test(text)||/^(?:[“「《"']|他说|她说|我说|听说|据说|为什么|是否|怎么|可以吗)/.test(text))return
  const plan:CalendarPlan={action:'add'}
  const parsed=temporal(text,now,plan)
  const calendarPrefix=/^在(?:我(?:的)?)?(?:本地)?日历(?:上|里|中)?\s*/
  const command=parsed.remainder.trim().replace(prefix,'').replace(calendarPrefix,'').replace(/^在\s*(?=(?:安排|创建|添加))/,'')
  let title:string|undefined
  const into=command.match(/^(?:把|将)\s*(.*?)\s*(?:加(?:入|进|到)|添(?:加)?到|记(?:入|到)|放(?:入|到))\s*(?:我(?:的)?)?(?:本地)?日历(?:[里中上])?(?:[，,。\s]*)$/)
  const schedule=command.match(/^(?:安排|新建|创建|添加|新增|加)(?:一?[个项条场次份])?\s*(.*)$/)
  if(into)title=into[1]
  else if(schedule && (/^(?:安排)/.test(command)||/日程|日历|行程|会议/.test(text))){
    title=schedule[1].replace(/^(?:日程|行程|日历事件)\s*[，,。:：]?\s*/,'').replace(/^(?:标题|主题|名称)(?:是|为|叫|[:：])?\s*/,'')
  }else return
  title=trimTitle(title)
  if(title&&title.length<=160)plan.title=title
  return plan
}
function modelClock(raw:unknown):Clock|undefined {
  if(typeof raw!=='string')return
  const match=raw.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/)
  if(!match)return
  const hour=Number(match[1]),minute=Number(match[2])
  if(hour>23||minute>59)return
  return {minute:hour*60+minute,ambiguous:false}
}
function modelDate(raw:unknown,now:number){
  if(typeof raw!=='string')return ''
  const value=raw.trim().replace(/\//g,'-')
  if(/^\d{4}-\d{1,2}-\d{1,2}$/.test(value)){
    const [year,month,day]=value.split('-')
    return dateValue(`${year}-${month.padStart(2,'0')}-${day.padStart(2,'0')}`,now)
  }
  return dateValue(value,now)
}
function modelDescription(raw:unknown){
  if(typeof raw!=='string')return ''
  return raw.trim().replace(/^(?:会议|日程)?(?:内容|内容为|内容是)(?:是|为|[:：])?\s*/,'').trim().slice(0,1000)
}

/**
 * Prefer the semantic fields extracted by the model. The deterministic parser
 * remains a fallback for older model responses and for missing temporal detail,
 * but it must never overwrite the model's title or content.
 */
export function calendarPlanFromRoute(route:any,raw:string,now:number):CalendarPlan|undefined {
  const value=route?.calendar
  if(!value||typeof value!=='object'||Array.isArray(value))return calendarRequest(raw,now)
  const fallback=calendarRequest(raw,now)
  const action=value.action==='query'?'query':value.action==='recommend'?'recommend':value.action==='add'?'add':fallback?.action??'add'
  const plan:CalendarPlan={...(fallback||{}),action}
  const title=typeof value.title==='string'?trimTitle(value.title.trim().slice(0,160)):''
  if(title)plan.title=title;else delete plan.title
  const description=modelDescription(value.description)
  if(description)plan.description=description;else delete plan.description
  if(typeof value.date==='string'){
    const date=modelDate(value.date,now)
    if(date)plan.date=date
  }
  if(typeof value.start==='string'){
    const start=modelClock(value.start)
    if(start)plan.start=start
  }
  if(typeof value.end==='string'){
    const end=modelClock(value.end)
    if(end)plan.end=end
  }
  if(Number.isSafeInteger(value.durationMinutes)&&value.durationMinutes>0&&value.durationMinutes<=1440){
    plan.duration=value.durationMinutes
  }
  if(typeof value.end==='string'&&Number.isSafeInteger(value.durationMinutes)===false)delete plan.duration
  if(Number.isSafeInteger(value.durationMinutes)&&!value.end)delete plan.end
  return plan
}
function endMinute(plan:CalendarPlan){
  if(!plan.end)return (plan.start?.minute||0)+(plan.duration??30)
  const start=plan.start?.minute||0
  const m=plan.end.minute
  if(m<0)return m
  // Midnight at the end of an afternoon/evening slot belongs to the next
  // day, not earlier the same day. After such a start, "12:00" is midnight.
  if(m===0&&start>0)return 1440
  if(m===720)return start<720?720:1440
  if(!plan.end.ambiguous)return m
  const pm=start>=720
  return m%720+(pm?720:0)
}
export function calendarQuestion(plan:CalendarPlan,now:number){
  let field:Field,prompt:string,labels:string[]
  if(plan.foreignZone){field='zone';prompt='本地日历使用上海时间。请告诉我换算后的上海日期和具体钟点。';labels=[]}
  else if(!plan.date){field='date';prompt='日程是哪一天？可以直接说具体日期和时间。';labels=['今天','明天','后天']}
  else if(plan.action==='query')return
  else if(!plan.start||plan.start.minute<0){field='time';prompt='日程几点开始？请带上上午或下午，也可以使用 24 小时制。';labels=plan.startChoices||(plan.period?[plan.period+'三点',plan.period+'四点']:['上午九点','下午三点'])}
  else if(plan.start.ambiguous){field='period';prompt='你指的是上午还是下午？';const m=plan.start.minute%720;labels=['上午 '+timeLabel(m),'下午 '+timeLabel(m+720)]}
  else if((plan.duration!==undefined&&(!Number.isSafeInteger(plan.duration)||plan.duration<=0||plan.duration>1440))||endMinute(plan)<=plan.start.minute||plan.end&&plan.duration!==undefined&&endMinute(plan)-plan.start.minute!==plan.duration){
    field='end';prompt='请确认日程的结束时间或时长。结束时间需要晚于开始时间。';labels=['30分钟','1小时']
  }else if(!plan.title){field='title';prompt='这个日程叫什么？请说出或输入标题。';labels=[]}
  else return
  return {field,prompt,choices:labels.map((label,i)=>({id:'calendar-'+i,label,value:field==='date'?dateValue(label,now):field==='period'?label.slice(3):label}))}
}
export function calendarAnswer(plan:CalendarPlan,field:Field,input:string,now:number){
  const text=input.trim().replace(/[。！!]+$/,'').trim(),next={...plan}
  if(!text||nonAction.test(text)||/^(?:取消|跳过|不回答|不要|别|不是|不能|不用|先不|暂不|不必|有哪些待确认|读一下|你好|谢谢|请帮我|给.+写|发出去|确认发送|发送邮件)/.test(text))return
  if(field==='conflict'&&/^(?:仍然|还是|继续|照常|保持|确认|添加|加上|取消|算了|不要|不添加|放弃|不加|不加入)/.test(text))return next
  if(field==='period'&&/^(上午|早上|下午|晚上)的?$/.test(text)&&next.start){next.start={minute:next.start.minute%720+(/下午|晚上/.test(text)?720:0),ambiguous:false};return next}
  if(field==='zone')delete next.foreignZone
  const parsed=temporal(text,now,next,field)
  const title=parsed.remainder.trim().match(/^(?:标题|主题|名称)(?:是|叫|为|[:：])\s*(.+)$/)?.[1]||(field==='title'&&!parsed.hasTime&&!parsed.hasDate&&text.length<=160&&!/(?:什么|如何|为什么|吗)$/.test(text)?text:'')
  if(title&&title.length<=160)next.title=trimTitle(title)
  if(title)return next
  const rest=parsed.remainder.replace(/(?:就)?(?:定在|安排在|选在|选|在)|(?:时间|日期)(?:是|为)?|开始|结束|持续|[，,。的\s]/g,'')
  if(!rest&&(parsed.hasDate||parsed.hasTime||parsed.hasDuration))return next
}
export function eventTimes(plan:CalendarPlan){
  const midnight=Date.parse(plan.date+'T00:00:00+08:00')
  return {startAt:new Date(midnight+plan.start!.minute*60000).toISOString(),endAt:new Date(midnight+endMinute(plan)*60000).toISOString(),timeZone:zone,defaultDuration:!plan.end&&plan.duration===undefined}
}
const guardTitle=(title:string)=>String(title||'').trim().replace(/\s+/g,' ').toLowerCase()
export function calendarGuard(plan:CalendarPlan,nowMs:number,events:CalendarGuardEvent[],options:{allowConflict?:boolean}={}):CalendarGuardResult{
  const {startAt,endAt}=eventTimes(plan)
  const start=Date.parse(startAt),end=Date.parse(endAt)
  if(!Number.isFinite(start)||!Number.isFinite(end))return {status:'invalid',reason:'日期或时间无效'}
  if(end<=start)return {status:'invalid',reason:'结束时间必须晚于开始时间'}
  if(end-start>86400000)return {status:'invalid',reason:'单个会议不能超过 24 小时'}
  if(start<nowMs)return {status:'past',startAt,endAt}
  const overlapping=events.filter(event=>{
    const from=Date.parse(event.startAt),to=Date.parse(event.endAt)
    return Number.isFinite(from)&&Number.isFinite(to)&&from<end&&to>start
  })
  const title=guardTitle(plan.title||'')
  const duplicate=overlapping.find(event=>guardTitle(event.title)===title&&Date.parse(event.startAt)===start&&Date.parse(event.endAt)===end)
  if(duplicate)return {status:'duplicate',event:duplicate,startAt,endAt}
  if(options.allowConflict||!overlapping.length)return {status:'ok',startAt,endAt}
  return {status:'conflict',conflicts:overlapping,startAt,endAt}
}
export function calendarTimeRange(row:{startAt:string;endAt:string}){
  const start=new Date(row.startAt),end=new Date(row.endAt)
  return shanghaiDate.format(start)+' '+shanghaiTime.format(start)+'–'+(shanghaiDate.format(start)===shanghaiDate.format(end)?'':shanghaiDate.format(end)+' ')+shanghaiTime.format(end)
}
