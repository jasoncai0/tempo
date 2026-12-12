import {sendInstruction,trustedSendInput} from './send-permission.ts';
export type CardChoice={approvalId?:string;questionId?:string;label:string};
export const affirmSend=(text:string)=>sendInstruction(text)?.kind==='confirm';
export const rejectSend=(text:string)=>/^(?:取消发送|拒绝发送|不要发(?:送)?|先别发(?:送)?|不发送|不发了|别发(?:送)?了?|拒绝|取消)[。！!\s]*$/.test(text.trim());
export const directoryRequest=(text:string)=>/^(?:(?:请|帮我)?(?:读|列|说|看|查看|重读)(?:一?下|一遍|出)?(?:所有|全部)?(?:待确认(?:的)?(?:事项|问题|预览|卡片)?|待处理(?:的)?(?:事项|问题|卡片))|(?:目前|现在|还有)?(?:都?有哪些|有什么|还有什么|有几个)(?:待确认|待处理|要确认)(?:的)?(?:事项|问题|预览|卡片)?)[。？?！!\s]*$/.test(text.trim());
export const rereadRequest=(text:string)=>/^(?:(?:请|帮我)?(?:再|重新)?(?:重读|朗读|读|念|播报)(?:一下|一遍|一遍儿)?(?:刚才的|这个|这张|这封)?(?:发送预览|预览|澄清问题|问题|选项|卡片)?)[。！!\s]*$/.test(text.trim());
export function spokenNumber(text:string) {
  const found=text.match(/^(?:(?:请|帮我)?(?:读一下|读|重读|念|选择|选|打开|我要)?\s*第?\s*)(\d+|[一二两三四五六七八九十]+)\s*(?:个|项|条|封|份|号|张)?(?:问题|卡片|预览)?[。！!\s]*$/);
  if(!found)return;
  const str=found[1].replace('两','二');
  if(/^\d+$/.test(str))return Number(str);
  const digits='〇一二三四五六七八九';
  const [tens,ones]=str.split('十');
  return ones===undefined?digits.indexOf(str):(digits.indexOf(tens)||1)*10+digits.indexOf(ones);
}
export function previewText(card:any) {
  return '发送预览。收件人 '+card.recipient+'，地址 '+card.recipientEmail+'。主题 '+card.subject+'。版本 '+card.revision+'。正文如下。\n'+card.body+'\n正文结束。要投递请说“确认发送”，要保留草稿请说“取消发送”。';
}
export function questionText(question:any) {
  return question.text+' '+question.choices.map((c:any,i:number)=>'第 '+(i+1)+' 项，'+c.label+(c.revision?'，版本 '+c.revision:'')+'。').join('')+'请说要选择的项号，也可以直接说其他答案，或说“取消这个问题”。';
}
export function authenticAffirmation(m:any) {
  return Boolean(m.approvalId&&m.segmentIds?.length)&&trustedSendInput(m,affirmSend);
}
