// Privileged instructions are recognized only as a complete user utterance.
// A model-proposed intent or a phrase embedded in an email cannot grant permission.
const compact=(text:string)=>text.normalize('NFKC').trim().replace(/[\s，,。；;！!、]/g,'');
const future='(?:后续|之后|今后|以后|往后|从今以后|接下来)';
const mail='(?:(?:给我|帮我)?(?:发(?:送)?(?:邮件|信)?|发件|寄信)(?:时|前|的时候)?)?';
const skip='(?:都|就)?(?:不(?:再)?需要|不用(?:再)?|无需(?:再)?|不要(?:再)?)';
const confirmAgain='(?:(?:每次|逐次|反复|重复|再次|再|二次|第二次|单独|额外|一一)(?:再)?)*(?:向我|跟我|让我|找我|我)?(?:再|二次|重复|再次)?(?:确认|批准|再问我)(?:了)?';
const grant=new RegExp('^(?:'+future+mail+skip+confirmAgain+'|(?:开启|启用|允许)(?:发件|发送邮件)?免(?:二次|重复)?确认(?:发送|发件)?)$');
const revoke=/^(?:(?:撤销|撤回|关闭|取消|停用)(?:邮件|发件|发送)?免(?:二次|重复)?确认(?:发送|发件|授权|权限)?|(?:恢复|重新启用)(?:发件|发送邮件)?每次(?:发件|发送邮件|发送)?(?:前)?确认|(?:以后|今后|后续)(?:发(?:送)?(?:邮件)?|发件)?(?:都|还是)?(?:要|需要|请)(?:每次|逐次)?(?:先|向我|跟我|让我|再)?确认)$/;
const yes=/^(?:(?:好的?|可以|是的|没问题))?(?:我(?:已经|已)?|我现在)?(?:确认|同意|批准)(?:请|可以|直接|现在|立即|马上)?(?:(?:把)?(?:这封|该封)(?:邮件)?|将其)?(?:发送|发出(?:去)?|发吧|寄出(?:去)?)(?:(?:这封|该封)?邮件|吧|了)?$/;
const send=/^(?:请|帮我|把这封邮件|把这封|这封邮件|这封|现在|直接|麻烦|那就)*(?:发送(?:这封邮件|邮件)?|发出去|发出|寄出去|发吧)(?:吧|啦)?$/;
export type SendInstruction={kind:'confirm'|'send'|'grant'|'revoke';enable:boolean;target?:string};
export function sendInstruction(text:string):SendInstruction|undefined {
  const value=compact(text||'');
  if(revoke.test(value))return {kind:'revoke',enable:false};
  if(grant.test(value))return {kind:'grant',enable:true};
  const start=value.search(new RegExp(future+'|开启免|启用免'));
  const current=start>0?value.slice(0,start):value;
  const enable=start>0&&grant.test(value.slice(start));
  if(start>0&&!enable)return;
  if(yes.test(current)||/^(?:好(?:的)?|可以|是的|没问题)(?:那就|就|请)?(?:按(?:这个|当前|这份)版本)?(?:直接|现在)?(?:发送|发出去|发吧|寄出去)(?:这封邮件|邮件|吧)?$/.test(current))return {kind:'confirm',enable};
  if(!enable&&send.test(current))return {kind:'send',enable:false};
  const named=current.match(/^(?:请|帮我)?(确认|同意|批准)?(?:现在|直接)?(?:把这封(?:邮件)?)?(?:发送给|发给|寄给)\s*(Maya|Leo|小林|晓琳|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})$/i);
  if(named)return {kind:named[1]?'confirm':'send',enable,target:named[2]};
}
export function sendAfterWriting(text:string){
  const match=text.trim().match(/(?:[。！!，,；;\s]|^)((?:写完(?:之)?后|起草完成后|草稿写好后|写好后|写完|拟好后|完成草稿后)(?:请|就|再|直接|立即)?(?:发送(?:邮件)?|发出去|寄出去))[。！!\s]*$/);
  if(!match||/[“”「」"？?]|(?:别|不要|不用|无需|不必|千万别).{0,8}(?:发|寄)/.test(text))return;
  return text.slice(0,match.index).trim();
}
export function trustedSendInput(m:any,verify:(text:string)=>boolean){
  if(m.edited||m.cardContextMismatch||m.questionId||m.answerMode==='custom'||m.cardChoices?.length||m.uncertainties?.length||!verify(m.text))return false;
  if(!m.segmentIds?.length)return m.submitMode==='typed'&&(!m.rawText||verify(m.rawText));
  if(!m.connectionId||!['auto','manual'].includes(m.submitMode)||!verify(m.rawText)||!Array.isArray(m.segments)||m.segments.length!==m.segmentIds.length)return false;
  return m.segments.every((s:any,i:number)=>s.id===m.segmentIds[i]&&s.connectionId===m.connectionId&&!s.edited&&!s.failed&&!s.uncertainties?.length&&(!s.captureRawText||verify(s.captureRawText))&&
    ['approvalId','draftId','draftRevision','draftSelected','sendContextId','sendPermissionVersion'].every(key=>(s[key]??'')===(m[key]??'')))&&verify(m.segments.map((s:any)=>s.rawText).join(' '))&&verify(m.segments.map((s:any)=>s.text).join(' '));
}
