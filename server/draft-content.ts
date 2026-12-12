// Only the actual user turn can grant access to a project source or supply
// text for a draft. Model-generated subjects, supplements and chat history do
// not establish provenance.
export type DraftContent = {mode:'atlas'|'user'|'missing'; facts:string[]; subject?:string}

const transfer = /转[帐账]|汇款|打款|转(?:给|入|出)|把.{0,18}(?:元|块|钱).{0,6}转|转\s*[零一二两三四五六七八九十百千万\d]+\s*[元块]/
const mailRequest = /(?:写|拟|起草|草拟|准备|发|寄|撰写).{0,30}(?:邮件|封信|周报|邀请函)|(?:在|用|通过)邮件.{0,12}(?:通知|告诉|提醒|请|说)|邮件(?:正文|内容)(?:是|为|写|[:：])/
const tell = /(?:告诉|通知|提醒|转告|告知)(?!邮件|信件|函|书)(?:一下)?\s*(?:对方|收件人|客户|同事|大家|[他她您你]们?|Maya|Leo|小林|晓琳)?\s*[，,:：]?\s*/i
const bodyMarker = /(?:正文|邮件内容|具体内容|内容|要点)(?:里|中|请)?\s*(?:(?:改|换|修改|替换|更改|调整)(?:成|为)|写(?:成|为|上)?|就是|是|为|如下|[:：])\s*[:：]?\s*/
const replacementMarker=/(?:邮件)?(?:正文|内容)(?:请|全部|都|只)?\s*(?:(?:调整|修改|更改|替换|改|换)(?:为|成)\s*[:：]?|写\s*[:：])\s*/u
export const writingRequest=/(?:写|拟|起草|准备|草拟|整理|撰写|发一?封|寄一?封).{0,26}(?:邮件|周报|邀请|进展信|封信|复盘|封.*信)/

export function explicitBodyReplacement(raw:string) {
  const marker=replacementMarker.exec(raw)
  if(!marker)return
  const instruction=raw.slice(0,marker.index)
  // A replacement mentioned inside a new mail's instructions or quoted
  // content is not an edit of the currently focused draft.
  if(writingRequest.test(instruction)||mailRequest.test(instruction.replace(/(?:寄|发)给/g,'给'))||bodyMarker.test(instruction))return
  const value=raw.slice(marker.index+marker[0].length).trim()
  const quoted=value.match(/^(?:“(.*)”|「(.*)」|『(.*)』|‘(.*)’|"(.*)")[。]?$/su)
  const body=quoted?quoted.slice(1).find(v=>v!==undefined)!.trim():value
  return {instruction,body}
}
const writingWords = /(?:这[封次]|正文|内容|语气|风格|措辞|请|只|就|仅|先|写得|写的|写|要|再|更|用|一点|些|正式|只写|保留|聚焦|主要|关注|风险|进展|全部|资料|简单|简短|简洁|礼貌|详细|长点|短点|一点儿|一些|一点点|一点|呢|吧|些|一封|邮件|邀请|周报|通知|项目|发出去|发送|可以|随便|你定|你决定|不知道|都行|好|好的|行|。|！|!|[\s，,])/gu
const onlyWriting = (text:string) => !text.replace(writingWords,'')
const independent = /(?:请|帮我|替我|麻烦).{0,6}(?:起草|写封|写一封|查一下|查查|查询|搜一下)|(?:给|为).{0,25}(?:写|拟).{0,4}(?:一封|封|邮件|周报)|^(?:我要你|我想要你|你能|你会|你可以|顺便问)|^(?:别发|先别发|取消发送|确认发送|发出去|查查进度|改给|收件人改|选第|第[一二三四五六七八九])/i
const taskToAssistant=/^(?:你好[，,。！!\s]*)?(?:请|麻烦|我想要?你|我希望你)?(?:帮我|替我|给我)(?:现在|马上|立刻)?(?:进行转账|转账|打款|汇款|订|买|点|查|搜|找|计算|打开|播放|预订|取消|修改|设置|写|发)/
const sourceNoun=/(?:示例|演示|项目|本周|这周)(?:项目)?(?:的)?(?:资料|材料|记录|日志)/
const namedProject=/\b([A-Za-z][\w-]*)\s*(?:的\s*)?项目/

export function isTransferAction(raw:string) {
  if (!transfer.test(raw)) return false
  // Mentioning that no email is wanted is not an instruction to compose one.
  const affirmativeMail = raw.replace(/(?:别|不要|不用|无需|先不)(?:再)?(?:给.{0,16})?(?:写|发|寄)(?:一?封)?邮件/gu,'')
  if (mailRequest.test(affirmativeMail) || tell.test(affirmativeMail) || bodyMarker.test(affirmativeMail)) return false
  return /(?:帮|替|给)我|我要|我想|请|麻烦|你.{0,5}(?:转账|汇款|打款)|^(?:你好[，,！!\s]*)?(?:现在|立即|马上|先|直接)?(?:把|转|汇款|打款)/.test(raw.trim())
}
function projectAllowed(request:string) {
  if (/无关\s*Atlas|与\s*Atlas\s*无关|(?:不|别|勿|无需|禁止)(?:需要)?(?:使用|用|要|读|查|引用|根据|参考)?[^，。！？!?,\n]{0,16}(?:Atlas|示例|演示|项目资料|项目材料)|排除\s*Atlas/i.test(request)) return false
  if(/(?:格式|风格|语气|排版|样式)[^。！？!?,，]{0,14}Atlas|Atlas[^。！？!?,，]{0,20}(?:格式|风格|语气|排版|样式)/i.test(request))return false
  const named = request.match(namedProject)
  if (named && named[1].toLowerCase()!=='atlas') return false
  if (/\bAtlas\b\s*(?:项目)?(?:的)?\s*(?:周报|进展|进度|复盘|邀请|风险|报告|更新|资料|材料)/i.test(request)) return true
  return sourceNoun.test(request) && /(?:查看|查阅|看看|看|查|读取|读|参考|根据|使用|按照|依据|用|结合|整理|引用)\s*(?:一下)?\s*(?:(?:这周|本周|现有|当前|本地|最新)(?:的)?\s*)?(?:(?:演示|示例|Atlas)\s*(?:的)?\s*)?(?:项目(?:的)?)?(?:资料|材料|记录|日志)/i.test(request)
}
function subjectFrom(raw:string) {
  const explicit=raw.match(/(?:邮件)?(?:主题|标题)\s*(?:叫作|叫|写为|写成|是|为|[:：])\s*[:：]?\s*[《“「"]?([^，。！？!?,；;\n》”」"]{1,70})/)
  const topic=raw.match(/关于\s*(.{1,55}?)\s*(?:的(?:一封)?(?:邮件|信|通知|邀请|报告)|[，,。；;]|$)/)
  const value=(explicit?.[1]||topic?.[1]||'').trim()
  return value && !independent.test(value) ? value : undefined
}
function cleanFact(text:string) {
  // A separate sentence or clause directed at the assistant is an instruction,
  // even when it follows the requested email text.
  const parts=text.trim().replace(/^[“‘「"『]+|[”’」"』]+(?=[。！？!?]?$)/gu,'')
    .split(/(?<=[。！？!?；;])\s*|[\n]+|(?<=[，,])\s*(?=(?:写得|语气|收件人|不要发送|先别发|不用发|先不发|别发|帮我|请帮我|顺便|另外(?:请|帮我)))/u)
  const facts:string[]=[]
  for(const part of parts){
    const value=part.trim().replace(/^[，,：:\s]+|[，,；;\s]+$/gu,'')
    if (!value || onlyWriting(value) || independent.test(value) || taskToAssistant.test(value) || /^(?:你好|您好|喂|谢谢|晚安|早上好)[。！？!?]*$/.test(value) || /^(?:写得|写成|语气|先别发|先不发|暂时不发|先留草稿|不要发送|顺便|另外请|请帮我拟)/.test(value)) continue
    facts.push(/[。！？!?.]$/.test(value) ? value : value+'。')
  }
  return facts
}
export function explicitAddition(raw:string):string|undefined {
  const match=raw.match(/(?:加(?:上)?一[句条]|补(?:上)?一[句条]|再加上|追加(?:一句)?)[：:\s]*(.+)$/su)
  if (!match || isTransferAction(raw) && !mailRequest.test(raw)) return
  return cleanFact(match[1]).join('') || undefined
}

function requestParts(text:string, answer:boolean) {
  // The closing quote separates the dictated body from delivery directions.
  const envelope=text.match(/^(.*?)[“‘「『"]([^”’」』"]+)[”’」』"]([，,；;。\s]*(?:作为邮件|用邮件|通过邮件)?(?:然后|再|请)?(?:发送|发|寄)给[^，。！？!?]+[。！!\s]*)$/su)
  if(envelope)return {instruction:envelope[1]+envelope[3],content:envelope[2]}
  const mail=mailRequest.test(text)
  const marker=bodyMarker.exec(text) || ((mail || answer) && tell.exec(text))
  if(marker)return {instruction:text.slice(0,marker.index),content:text.slice(marker.index+marker[0].length)}

  const invite=text.match(/(?:邮件|一封信)[，,：:\s]*(?:想|请帮我)?邀请\s*(?:Maya|Leo|[他她]们?|对方|大家|小林|晓琳)?\s*((?:来|一起|参加|出席|共进).+)$/isu)
  if(invite)return {instruction:text.slice(0,text.length-invite[1].length),content:'邀请你'+invite[1]}
  const stated=text.match(/(?:写|发|寄|起草|拟).{0,25}(?:邮件|封信)[，,：:\s]*(?:就说|就是说|说|写上)\s*[:：]?\s*(.+)$/su)
  if(stated)return {instruction:text.slice(0,text.length-stated[1].length),content:stated[1]}

  if(mail){
    // A factual clause following the addressing instruction may be the entire
    // body. Keep the original punctuation and numerals when taking the slice.
    const clauses=text.split(/(?<=[，,；;。\n])/u)
    const start=clauses.findIndex((part,i)=>i>0 && !/主题|标题|正文|收件人/.test(part) && isContentAnswer(part))
    if(start>=0)return {instruction:clauses.slice(0,start).join(''),content:clauses.slice(start).join('')}
  }
  if(answer && !mail && !(sourceNoun.test(text) && projectAllowed(text)))return {instruction:'',content:text}
  return {instruction:text,content:''}
}
// A recipient's words may themselves mention contacts, revisions or sending.
// They must not be routed as instructions to the assistant.
export function draftInstruction(raw:string) {
  return requestParts(raw,false).instruction
}

export function draftContent(raw:string,{answer=false}:{answer?:boolean}={}):DraftContent {
  const text=raw.trim()
  if (!text || isTransferAction(text)) return {mode:'missing',facts:[]}
  const {instruction,content}=requestParts(text,answer)
  // Words intended for the recipient never authorize access to demo data.
  const atlas=projectAllowed(instruction)
  const subject=subjectFrom(instruction)
  let facts=cleanFact(content)
  if (!facts.length && subject && !atlas && isContentAnswer(subject)) facts=cleanFact(subject)
  const mode=atlas ? 'atlas' : facts.length ? 'user' : 'missing'
  return {mode,facts,...(subject?{subject}:{})}
}

// Automatic answers to an unbound content question need an affirmative signal
// that the user is supplying mail text. The question's own free-text field can
// also accept other wording via draftContent(..., {answer:true}).
export function isContentAnswer(raw:string) {
  const text=raw.trim()
  if(!text || isTransferAction(text) || /[？?]\s*$/.test(text) || independent.test(text) || onlyWriting(text))return false
  if(bodyMarker.test(text) || tell.test(text))return draftContent(text,{answer:true}).facts.length>0
  return /(?:会议|开会|交付|发布|版本|材料|资料|样品|包裹|验收|评审|报价|款项|订单|预算|方案|设计稿|项目).{0,20}(?:已|将|改到|改为|推迟|延期|取消|完成|确认|开始|结束|未|还在|安排|推后)|(?:周[一二三四五六日天]|明天|今天|[上下]午|\d+点).{0,15}(?:开会|会议|见面|评审|交付|上线|验收|见)/.test(text)
}
