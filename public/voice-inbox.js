// VAD starts segments. Only finalized, explicitly locked groups may reach the router.
const STORAGE_KEY = 'viki.voice.inbox.v1';
const WINDOW = 800;
const separateRequest = /^(?:[，。；、\s]*(?:另外|另给|另起|另写|另发|另做|还有一(?:封|个)|再(?:给|帮).{0,12}(?:写|起草)(?:一|另一)))/u;
const incomplete = /(?:[…，、：,:]|(?:给|帮我|写封|写一封|写个|关于|因为|以及|然后|还有|改成|改给|有关|关于延期的))[。！!\s]*$/u;

// A fresh addressee and a fresh drafting verb together distinguish a second
// task from a correction such as “改给 Leo” or a continuation of “写封……” .
function newRecipientRequest(text) {
  return /^[，。；、\s]*(?:请|麻烦|能不能|能否)?(?:再|也|另外|另)?(?:帮我)?给\s*([^，。；！？]{1,18}?)\s*(?:起草|草拟|写|准备)(?=.{1,80})/u.exec(text)?.[1]?.trim().toLowerCase();
}
function startsAnother(previous, next) {
  if (separateRequest.test(next)) return true;
  const a=newRecipientRequest(previous), b=newRecipientRequest(next);
  return a && b && a!==b && !incomplete.test(previous);
}
function clauses(text) {
  return text.split(/(?<=[。！？；，,.!?;])\s*(?=(?:另外|另给|另写|另起|另发))/u).filter(Boolean);
}

function joined(segments) {
  return segments.filter(s=>s.text).map((s,i)=>(i ? s.joinBefore ?? ' ' : '')+s.text).join('').trim();
}

function units(text) {
  // Compare the spoken characters separately from punctuation and filler.
  return text.replace(/[\s，。！？、；：,.!?:;…“”‘’"'（）()]/gu, '')
    .replace(/([嗯呃])\1+/gu, '$1');
}

function criticalSpans(text) {
  // Punctuation can change a decimal, an address or the scope of “不”.
  const spans=text.match(/[A-Za-z0-9_+%.-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|[0-9]+(?:[.,:/-][0-9]+)*|[A-Za-z]+|(?:不要|不能|不用|不必|无需|禁止|没|不|别|勿)[\p{Script=Han}]{0,4}|(?:给|收件人|联系人)[\p{Script=Han}]{1,4}|[零〇一二两三四五六七八九十百千万亿]+(?:[年月日号点时分秒元角块天周次])?|小林|晓琳/gu) || [];
  return JSON.stringify(spans);
}
export function safeCorrection(raw, candidate) {
  if(typeof candidate!=='string'||!candidate.trim()||criticalSpans(raw)!==criticalSpans(candidate))return raw;
  // Keep an interrogative / quoted send confirmation distinguishable even
  // when the words and all other punctuation would otherwise normalize alike.
  if(/确认发送/.test(raw) && raw.trim()!==candidate.trim())return raw;
  const original=units(raw), proposed=units(candidate);
  if(original.length!==proposed.length)return raw;
  // The surrounding verb/measure word, document action, or clock time
  // establishes a common noun. Each rule changes just one homophonic character.
  const contextual=original
    .replace(/((?:起草|草拟|拟|写|寄|发)一封)[右油]件/gu,'$1邮件')
    .replace(/((?:请|烦请|麻烦)?查收)附见/gu,'$1附件')
    .replace(/((?:上午|下午|早上|晚上|中午)[零〇一二两三四五六七八九十\d]+点(?:半|[零〇一二两三四五六七八九十\d]+分)?的)会义/gu,'$1会议');
  for(let i=0;i<original.length;i++){
    if(proposed[i]!==original[i] && proposed[i]!==contextual[i])return raw;
  }
  return candidate.trim();
}

// Local controls are recognized only from a complete, standalone ASR utterance.
function spokenControl(raw) {
  const text=raw.trim().replace(/[。！!]+$/u,'').trim();
  const entries=[
    ['submit',/^(?:请)?提交(?:这段|这条|当前)?发言$/u],
    ['discard',/^(?:请)?丢弃(?:语音草稿|这段发言|当前发言)$/u],
    ['auto',/^(?:请)?(?:切换(?:到|为)?|开启)自动提交(?:模式)?$/u],
    ['manual',/^(?:请)?(?:切换(?:到|为)?|开启)手动提交(?:模式)?$/u],
    ['speechOn',/^(?:打开|开启|恢复)语音播报$/u], ['speechOff',/^(?:关闭|关掉)语音播报$/u],
    ['hangup',/^(?:请)?挂断(?:语音|通话)$/u]
  ];
  for(const [type,pattern] of entries) if(pattern.test(text))return {type};
  const edit=text.match(/^把上一(?:句|段)改成[，,:：]?(.+)$/u);
  if(edit)return {type:'edit',text:edit[1].trim()};
  const voice=text.match(/^(?:请)?(?:切换(?:到|为)?|换成)(温暖|清晰|沉稳)(?:音色|声音|角色)$/u);
  if(voice)return {type:'voice',voice:({温暖:'coral',清晰:'alloy',沉稳:'onyx'})[voice[1]]};
}
export function createInbox({
  onSubmit = async () => {}, onDraft = () => {}, onGuard = () => {}, onStatus = () => {},
  onError = () => {}, onTrace = () => {}, onOnset = () => {}, onControl = () => {}, onDelivered = () => {}, getComposerText = () => '', getSendTarget, saveSegment, discardSegments, beforeSubmit, correct, storage
} = {}) {
  let stored;
  try { stored = JSON.parse(storage?.getItem(STORAGE_KEY) || 'null'); } catch {}
  let sequence = Number(stored?.sequence) || 0;
  let groups = Array.isArray(stored?.groups) ? stored.groups
    .filter(g => Array.isArray(g.segments) && (g.segments.length || g.lead?.text))
    .map(g => ({...g, held:true, lock:null, segments:g.segments.map(s => ({...s, final:!s.failed,shown:!s.failed}))})) : [];
  let mode = 'auto', binding = {}, delivering = false, lastGuard, storageFailed = false;
  const retired = new Set(), sealers = new Map();
  const corrections = new Map(), finalTimers = new Map(), autoTimers = new Map();
  const captureWaiters = new Set();
  let deliveringConnection;

  function capturePending(connectionId) {
    if (deliveringConnection===connectionId) return true;
    let blocked=false;
    return groups.filter(g=>g.connectionId===connectionId).some(g=>{
      if (g.fnHeld || g.segments.some(s=>!s.final && !s.failed)) return true;
      // A failed delivery retains its original ID for a user-initiated retry.
      if (g.segments.some(s=>s.failed) || (!g.lock && g.messages?.length)) blocked=true;
      return !blocked && (g.lock || (mode==='auto' && !g.manualHold && !g.held && g.segments.length));
    });
  }
  function whenCaptureSettled(connectionId) {
    if (!capturePending(connectionId)) return Promise.resolve();
    return new Promise(resolve=>captureWaiters.add({connectionId,resolve}));
  }
  function checkSettled() {
    // A final "submit" control can remove its segment and lock a retained draft in the same turn.
    if(captureWaiters.size)queueMicrotask(()=>{
      for(const waiter of captureWaiters) if(!capturePending(waiter.connectionId)) {
        captureWaiters.delete(waiter); waiter.resolve();
      }
    });
  }

  function persist() {
    if (!storage) return;
    const durable = groups.map(g => ({
      id:g.id, connectionId:g.connectionId, messages:g.messages,lead:g.lead,manualHold:g.manualHold,
      segments:g.segments.filter(s=>s.final||s.failed).map(s=>({...s}))
    })).filter(g=>g.segments.length || g.lead?.text);
    try { storage.setItem(STORAGE_KEY, JSON.stringify({sequence,groups:durable})); }
    catch { if (!storageFailed) onError('浏览器无法保存待提交发言，刷新前请先提交。'); storageFailed = true; }
  }
  function editableGroups() { return groups.filter(g=>!g.lock && !g.messages?.length); }
  function composerEntries(open) {
    return open.flatMap(g=>[g.lead,...g.segments.filter(s=>s.shown && !s.failed)].filter(s=>s?.text));
  }
  function displayText(entries) {
    return entries.map((s,i)=>(i ? s.joinBefore ?? ' ' : '')+s.text).join('');
  }
  function showReady() {
    const waiting=new Set(groups.filter(g=>g.segments.some(s=>!s.final && !s.failed)).map(g=>g.connectionId));
    for(const g of groups) {
      if(waiting.has(g.connectionId))continue;
      const first=g.segments.find(s=>s.final && !s.failed);
      // A continuation becomes one edited mixed-input message. An explicitly
      // separate task keeps the typed lead as its own, unprivileged delivery.
      if(g.lead?.text && first && !g.messages && !startsAnother(g.lead.text,first.text)) {
        first.text=joined([g.lead,first]);first.edited=true;first.revision++;
        g.lead=null; saveSegment?.({...first});
      }
      for(const s of g.segments)if(s.final && !s.failed)s.shown=true;
    }
  }
  function notify(save = true, cleared = false) {
    const waitingFinal=groups.some(g=>g.segments.some(s=>!s.final && !s.failed));
    showReady();
    if (save) persist();
    const segments = groups.flatMap(g => g.segments.map(s=>({...s,recovered:!!g.held,editable:s.shown && !s.failed && !g.lock && !g.messages})));
    const hasPending = groups.some(g=>g.segments.length || g.lead?.text);
    if (lastGuard !== hasPending) { lastGuard = hasPending; onGuard(hasPending); }
    const editable=editableGroups(), retry=groups.find(g=>!g.lock && g.messages?.length);
    const composerText=displayText(composerEntries(editable));
    onDraft({text:composerText,composerText,hasComposerDraft:editable.length>0,retryText:retry?.messages[0].text,hasPending,waitingFinal,cleared:cleared && !hasPending,
      submitting:groups.some(g=>g.lock),retrying:groups.some(g=>!g.lock && g.messages?.length),
      failed:segments.some(s=>s.failed),edited:groups.some(g=>g.manualHold),recovered:groups.some(g=>g.held),segments});
    checkSettled();
  }
  function groupOf(id) { return groups.find(g=>g.segments.some(s=>s.id===id)); }
  function locate(id) { return groupOf(id)?.segments.find(s=>s.id===id); }
  function cancelAuto(g) { clearTimeout(autoTimers.get(g.id)); autoTimers.delete(g.id); }
  function cancelCorrection(id) {
    const c = corrections.get(id);
    clearTimeout(c?.timer); clearTimeout(c?.deadline);
    c?.controller?.abort();
    corrections.delete(id);
  }
  function forgetSegment(id) {
    cancelCorrection(id); sealers.delete(id); clearTimeout(finalTimers.get(id)); finalTimers.delete(id);
  }
  function scheduleAuto(g) {
    cancelAuto(g);
    if (mode !== 'auto' || g.fnHeld || g.held || g.manualHold || g.lock || !g.segments.length) return;
    const last = g.segments.at(-1);
    if (g.segments.some(s=>s.failed || !s.endedAt)) return;
    if(g.segments.some(s=>s.pushToTalk)){
      if(g.segments.every(s=>s.final)){lock(g,'auto');void drain();}
      return;
    }
    const deadline = last.endedAt + (incomplete.test(joined(g.segments)) ? WINDOW*2 : WINDOW);
    autoTimers.set(g.id,setTimeout(() => {
      if (g.segments.some(s=>!s.final)) return;
      lock(g,'auto'); void drain();
    },Math.max(0,deadline-Date.now())));
  }
  function lock(g, source) {
    if (g.fnHeld || g.lock || (!g.segments.length && !g.lead?.text)) return;
    cancelAuto(g); g.lock = source;
  }
  function messagesFor(g) {
    const batches = [];
    for (const segment of [g.lead,...g.segments].filter(Boolean)) {
      const prior=batches.at(-1);
      if(!prior || startsAnother(joined(prior),segment.text) || startsAnother(prior.map(s=>s.rawText || s.text).join(' '),segment.rawText || segment.text))batches.push([]);
      batches.at(-1).push(segment);
    }
    return batches.map(parts=>{
      const captures=parts.filter(s=>!s.keyboard);
      const first=captures[0];
      const edited=parts.some(s=>s.edited || s.keyboard);
      const shared=first && captures.every(s=>s.approvalId===first.approvalId && s.draftId===first.draftId &&
        s.draftRevision===first.draftRevision && s.draftSelected===first.draftSelected &&
        s.sendPermissionVersion===first.sendPermissionVersion && s.sendContextId===first.sendContextId);
      const target=shared && !edited ? first : {};
      return {
        id:parts[0].id,text:joined(parts),rawText:captures.map(s=>s.rawText).join(' ') || joined(parts),
        uncertainties:[...new Set(captures.flatMap(s=>s.uncertainties || []))],segmentIds:captures.map(s=>s.id),
        connectionId:g.connectionId,questionId:first?.questionId || null,approvalId:target.approvalId || null,
        draftId:target.draftId,draftRevision:target.draftRevision,sendPermissionVersion:shared ? first.sendPermissionVersion : undefined,
        ...(target.draftSelected && {draftSelected:true}),
        sendContextId:shared ? first.sendContextId : undefined,
        cardChoices:first?.cardChoices,edited,mode:captures.length ? g.lock : 'typed',
        segments:captures.map(s=>({...s})),mergeReason:batches.length>1?'independent-requests':captures.length>1?'continuation':'single-segment',
        submittedAt:Date.now()
      };
    });
  }
  async function drain() {
    if (delivering) return;
    delivering = true;
    try {
      while (true) {
        const g = groups.find((candidate,i)=>candidate.lock && candidate.segments.every(s=>s.final && s.shown && !s.failed) &&
          !groups.slice(0,i).some(prior=>prior.connectionId===candidate.connectionId && (prior.lock || prior.messages?.length || prior.segments.some(s=>s.failed))));
        if (!g) break;
        deliveringConnection=g.connectionId;
        g.messages ??= messagesFor(g);
        notify(); // Publish the lock and persist the ID before sending.
        const message = g.messages[0];
        if(!message)break;
        let acknowledgement;
        try {
          if(message.text){
            if (beforeSubmit) await beforeSubmit();
            acknowledgement=await onSubmit(message);
          } else discardSegments?.(message.segmentIds);
        }
        catch {
          g.lock = null; g.held = true;
          onError('发言尚未确认送达。点击“提交发言”可用原编号重试。'); notify(); continue;
        }
        g.messages.shift();
        if(g.lead?.id===message.id)g.lead=null;
        for (const id of message.segmentIds) retired.add(id);
        g.segments = g.segments.filter(s=>!message.segmentIds.includes(s.id));
        if (!g.segments.length && !g.lead?.text) groups = groups.filter(x=>x!==g);
        if(!message.text){notify(true,true);continue;}
        if(message.segmentIds.length)onTrace({type:'voice.submit',turnId:message.id,connectionId:message.connectionId,mode:message.mode,at:message.submittedAt,segmentIds:message.segmentIds});
        onStatus('发言已提交'); notify(true,true);
        try { await onDelivered(message,acknowledgement,!groups.length); } catch(error) { onError(error.message); }
      }
    } finally { delivering = false; deliveringConnection=undefined;checkSettled(); }
  }
  function begin(connectionId,{pushToTalk=false,binding:heardBinding=binding,sendTarget}={}) {
    let g = groups.at(-1);
    const last=g?.segments.at(-1);
    if (mode==='auto' && g && !g.lock && !g.held && !g.manualHold && last?.endedAt) {
      const window=!last.text || incomplete.test(joined(g.segments)) ? WINDOW*2 : WINDOW;
      if (Date.now()-last.endedAt>=window) lock(g,'auto');
    }
    if (!g || g.held || g.lock || g.connectionId!==connectionId || g.segments.some(s=>s.failed)) {
      const prefix=!editableGroups().length ? getComposerText() : '';
      g = {id:crypto.randomUUID(), connectionId, segments:[], held:false, lock:null,
        manualHold:Boolean(prefix) || groups.some(x=>x.manualHold)};
      if(prefix)g.lead={id:crypto.randomUUID(),keyboard:true,text:prefix};
      groups.push(g);
    }
    cancelAuto(g);
    const heard={questionId:heardBinding.questionId,cardChoices:heardBinding.cardChoices};
    const target=sendTarget ?? (getSendTarget ? getSendTarget() || {} : heardBinding);
    const frozen={};
    if(target.approvalId)frozen.approvalId=target.approvalId;
    else if(target.draftId && Number.isSafeInteger(target.draftRevision) && target.draftRevision>0) {
      frozen.draftId=target.draftId;frozen.draftRevision=target.draftRevision;
      if(target.draftSelected===true)frozen.draftSelected=true;
    }
    if(typeof target.sendContextId==='string' && target.sendContextId.length<=160)frozen.sendContextId=target.sendContextId;
    if(Number.isSafeInteger(target.sendPermissionVersion) && target.sendPermissionVersion>=0)frozen.sendPermissionVersion=target.sendPermissionVersion;
    const segment = {id:crypto.randomUUID(), groupId:g.id, connectionId, ...heard,...frozen, sequence:++sequence, rawText:'', text:'',
      startedAt:Date.now(), endedAt:null, finalizedAt:null, final:false, failed:false, revision:0};
    if(pushToTalk){g.fnHeld=true;segment.pushToTalk=true;segment.shown=true;}
    g.segments.push(segment);
    onTrace({type:'voice.onset',segmentId:segment.id,connectionId,at:segment.startedAt});
    onOnset(segment.id); notify(false);
    onStatus('正在听'); return segment.id;
  }
  function holdSegment(id) {
    const g=groupOf(id),s=locate(id);
    if(!s || s.endedAt || s.sealing || s.final || s.failed || g.lock || g.held)return false;
    cancelCorrection(id);cancelAuto(g);
    g.fnHeld=true;s.pushToTalk=true;s.shown=true;notify(false);
    return true;
  }
  function releaseHold(connectionId) {
    for(const g of groups.filter(g=>g.connectionId===connectionId && g.fnHeld)){
      g.fnHeld=false;
      for(const s of [...g.segments].filter(s=>s.pushToTalk && !s.final && !s.failed)){
        if(!s.endedAt)end(s.id);
        if(Object.hasOwn(s,'heldFinal')){
          const raw=s.heldFinal;delete s.heldFinal;final(s.id,raw);
        } else if(!finalTimers.has(s.id))finalTimers.set(s.id,setTimeout(()=>fail(s.id),12000));
      }
      if(groups.includes(g))scheduleAuto(g);
    }
    checkSettled();
  }
  function end(id) {
    const g = groupOf(id), s = locate(id);
    if (!s || s.endedAt || s.final || s.failed) return;
    s.endedAt = Date.now();
    if(!g.fnHeld)finalTimers.set(id,setTimeout(()=>fail(id),12000));
    scheduleAuto(g); onStatus('等你说完'); notify(false);
  }
  function requestCorrection(c) {
    if (c.job) return c.job;
    c.controller = new AbortController();
    c.job = Promise.resolve().then(()=>correct(c.raw,c.controller.signal))
      .then(candidate=>typeof candidate==='string' ? candidate : '').catch(()=> '');
    return c.job;
  }
  function partial(id, raw, fromFinal = false) {
    const s=locate(id);
    if (!s || s.final || s.failed || s.sealing || s.rawText===raw) return;
    cancelCorrection(id);
    if (!fromFinal && !s.firstPartialAt) {
      s.firstPartialAt=Date.now();
      onTrace({type:'voice.partial',segmentId:id,connectionId:s.connectionId,at:s.firstPartialAt});
    }
    // Preserve keyboard edits to a live Fn segment when later ASR deltas extend it.
    if(s.pushToTalk && s.edited) {
      if(raw.startsWith(s.rawText))s.text+=raw.slice(s.rawText.length);
    } else s.text=raw;
    s.rawText=raw; s.revision++;
    if (!s.pushToTalk && correct && raw.trim().length>=3) {
      const c = {raw,revision:s.revision};
      corrections.set(id,c);
      c.timer = setTimeout(()=>{ if (corrections.get(id)===c) requestCorrection(c); },240);
    }
    notify(false);
  }
  function final(id, raw) {
    const g = groupOf(id), s = locate(id);
    if (!s || s.final || s.sealing || s.failed) return;
    if(s.pushToTalk && g.fnHeld){
      s.heldFinal=typeof raw==='string'?raw:'';
      if(s.heldFinal.trim())partial(id,s.heldFinal.trim(),true);
      return;
    }
    if (typeof raw!=='string' || !raw.trim()) { fail(id); return; }
    raw = raw.trim();
    const control=spokenControl(raw);
    if(control && !s.edited) {
      forgetSegment(id);cancelAuto(g);
      g.segments=g.segments.filter(item=>item!==s);
      if(!g.segments.length && !(s.pushToTalk && g.lead?.text))groups=groups.filter(item=>item!==g);
      onTrace({type:'voice.final',segmentId:id,connectionId:s.connectionId,at:Date.now()});
      notify(true,Boolean(s.pushToTalk));
      if(control.type==='submit') {
        if(groups.some(group=>!group.lock && group.messages?.length))void retry();
        else if(groups.length)void submit();
        else onControl(control);
        return;
      }
      if(control.type==='discard') { if(groups.length)discard();else onControl(control);return; }
      if(control.type==='edit'){
        const last=groups.flatMap(group=>group.segments).filter(item=>item.final).at(-1);
        if(!last || !edit(last.id,control.text))onError('请先在手动模式说出要修改的草稿。');
      } else {
        onControl(control);
      }
      if(groups.includes(g) && !g.lock)scheduleAuto(g);
      void drain();
      return;
    }
    if (s.rawText!==raw) partial(id,raw,true);
    if (!s.endedAt) end(id);
    clearTimeout(finalTimers.get(id)); finalTimers.delete(id);
    s.sealing = true; s.asrFinalAt=Date.now();
    if(s.pushToTalk && correct && !s.edited && raw.length>=3)corrections.set(id,{raw,revision:s.revision});
    const c = corrections.get(id);
    function seal(candidate) {
      if (locate(id)!==s || s.final || !s.sealing) return;
      if(!s.edited)s.text = safeCorrection(raw,candidate);
      s.final = true; s.sealing = false;
      s.correction='raw';
      if (candidate?.trim()) {
        s.correctionCandidate=candidate.trim(); s.correctionRevision=s.revision;
        s.correction=s.text===s.correctionCandidate ? 'verified' : 'rejected';
      }
      s.uncertainties = /小林|晓琳/u.test(raw) ? ['小林／晓琳'] : [];
      s.finalizedAt = Date.now(); forgetSegment(id);
      const rawParts=clauses(raw), correctedParts=clauses(s.text);
      const parts=rawParts.length>1 && !s.edited ? rawParts.map((part,index)=>({
        ...s,id:index ? s.id+'-'+(index+1) : s.id,captureId:s.id,captureRawText:raw,
        clauseIndex:index,rawText:part,text:rawParts.length===correctedParts.length ? correctedParts[index] : part
      })) : [s];
      g.segments.splice(g.segments.indexOf(s),1,...parts);
      for (const part of parts) saveSegment?.({...part});
      onTrace({type:'voice.final',segmentId:id,connectionId:s.connectionId,at:s.finalizedAt});
      notify(); void drain(); if(!g.lock)scheduleAuto(g);
      if (!g.lock && mode==='manual') onStatus('发言未提交');
    }
    sealers.set(id,seal);
    if (!c || c.raw!==raw || c.revision!==s.revision) { seal(''); return; }
    clearTimeout(c.timer);
    c.deadline = setTimeout(()=>seal(''),4200);
    void requestCorrection(c).then(seal);
  }
  function fail(id) {
    const s = locate(id);
    if (!s || s.final || s.failed) return;
    s.failed=true; s.sealing=false; s.endedAt ??= Date.now(); forgetSegment(id);
    const g=groupOf(id); cancelAuto(g); g.lock=null;
    onError('这一段没有完整转写，请丢弃后重说。'); notify();
  }
  function restore(records, highWater) {
    if (Number.isSafeInteger(highWater)) sequence=Math.max(sequence,highWater);
    for (const item of records || []) {
      if (!item.id || !item.connectionId || !item.text || retired.has(item.id) || locate(item.id)) continue;
      let g=groups.find(g=>g.id===(item.groupId || item.id) && g.held && !g.lock && !g.messages);
      if (!g) {
        g={id:item.groupId || item.id,connectionId:item.connectionId,segments:[],held:true,lock:null};
        groups.push(g);
      }
      if(item.edited)g.manualHold=true;
      g.segments.push({...item,final:true,failed:false,sealing:false,rawText:item.rawText || item.text});
      sequence=Math.max(sequence,item.sequence || 0);
      g.segments.sort((a,b)=>a.sequence-b.sequence || (a.clauseIndex||0)-(b.clauseIndex||0));
    }
    groups.sort((a,b)=>(a.segments[0]?.startedAt || 0)-(b.segments[0]?.startedAt || 0));
    notify();
  }
  function edit(id,text) {
    const g=groupOf(id), s=locate(id);
    if(!s?.final||s.failed||g.lock||g.messages||typeof text!=='string'||text.length>8000)return false;
    g.manualHold=true;cancelAuto(g);
    s.text=text;s.edited=true;s.revision++;
    saveSegment?.({...s});notify();return true;
  }
  function editComposer(text) {
    const editable=editableGroups();
    if(typeof text!=='string'||text.length>8000||!editable.length)return false;
    for(const g of editable){g.manualHold=true;cancelAuto(g);}
    const entries=composerEntries(editable), before=displayText(entries);
    if(before===text){
      // A real input event (e.g. pasting identical words) still replaces
      // spoken evidence with an editor decision.
      for(const g of editable)for(const s of g.segments){
        if(s.failed||s.edited)continue;
        s.edited=true;s.revision++;
        if(s.final)saveSegment?.({...s});
      }
      notify();return true;
    }
    if(!entries.length){
      const g=editable[0];g.lead={id:g.lead?.id || crypto.randomUUID(),keyboard:true,text};
    } else {
      // Preserve unchanged captures on either side of the edit. The inserted
      // text belongs to the first touched capture, never every pending task.
      let left=0, suffix=0;
      while(left<before.length && left<text.length && before[left]===text[left])left++;
      while(suffix<before.length-left && suffix<text.length-left && before.at(-suffix-1)===text.at(-suffix-1))suffix++;
      const right=before.length-suffix, inserted=text.slice(left,text.length-suffix);
      let offset=0, placed=false;
      for(const [i,entry] of entries.entries()){
        const fragment=(i ? entry.joinBefore ?? ' ' : '')+entry.text;
        const end=offset+fragment.length;
        if((left<end || left===end && !placed) && right>=offset){
          const remaining=fragment.slice(0,Math.max(0,left-offset))+(placed?'':inserted)+fragment.slice(Math.max(0,right-offset));
          if(fragment!==remaining){
            entry.joinBefore=i ? remaining.match(/^\s*/u)[0] : '';
            entry.text=remaining.slice(entry.joinBefore.length);
            if(!entry.keyboard){entry.edited=true;entry.revision++;if(entry.final)saveSegment?.({...entry});}
          }
          placed=true;
        }
        offset=end;
      }
    }
    notify();return true;
  }
  function submit() {
    if(!groups.length)return Promise.resolve();
    for (const g of [...groups]) {
      if (g.segments.some(s=>s.failed)) { onError('有一段缺少定稿，请丢弃后重说。'); break; }
      lock(g,'manual');
    }
    notify();return drain();
  }
  function retry() {
    const g=groups.find(group=>!group.lock && group.messages?.length);
    if(g)lock(g,'manual');
    notify();return drain();
  }
  function discard() {
    // In-flight HTTP delivery may already have committed; it must be reconciled with its original ID.
    groups = groups.filter(g => {
      if (g.messages?.length) return true;
      cancelAuto(g); for (const s of g.segments) forgetSegment(s.id);
      const ids=g.segments.filter(s=>s.final).map(s=>s.id);
      for (const id of ids) retired.add(id);
      if (ids.length) discardSegments?.(ids); return false;
    });
    if (groups.length) onError('有发言已提交并等待回执，请重试确认送达。');
    notify(true,true);
  }
  function discardFailed() {
    for(const g of groups) {
      const failed=g.segments.filter(s=>s.failed);
      for(const s of failed){forgetSegment(s.id);retired.add(s.id);}
      g.segments=g.segments.filter(s=>!s.failed);
      if(failed.length)g.manualHold=true;
    }
    groups=groups.filter(g=>g.segments.length || g.lead?.text);
    notify();void drain();
  }
  function disconnect(connectionId) {
    for (const g of groups) {
      if(connectionId && g.connectionId!==connectionId)continue;
      cancelAuto(g);
      g.fnHeld=false;g.held=true; if (!g.messages) g.lock=null;
      for (const s of [...g.segments]) {
        // A final ASR text waiting only on optional correction is safe to preserve.
        if (s.sealing && !s.failed) sealers.get(s.id)?.('');
        forgetSegment(s.id);
      }
      if (g.segments.some(s=>!s.final)) onError('识别尚未完成的片段需要重说；已定稿的文字已保留。');
      g.segments=g.segments.filter(s=>s.final || (s.pushToTalk && s.failed));
      if (!g.messages) g.lock=null;
    }
    groups=groups.filter(g=>g.segments.length || g.lead?.text);
    notify();
  }
  function boundary(next) {
    const value=typeof next==='string'?{questionId:next}:next || {};
    if(JSON.stringify(value)===JSON.stringify(binding))return;
    binding=structuredClone(value);
    for(const g of groups) {
      if(g.held || g.lock || g.fnHeld) continue;
      if(mode==='auto' && !g.manualHold) lock(g,'auto'); else g.held=true;
    }
    void drain();
  }
  function setMode(next) {
    if (!['manual','auto'].includes(next) || mode===next) return;
    mode = next;
    for (const g of groups) { cancelAuto(g); if (!g.lock) g.held=true; }
    notify();
  }
  // Publish recovered state after the caller has bound its UI.
  queueMicrotask(()=>notify(false));
  return {begin,partial,end,final,fail,holdSegment,releaseHold,whenCaptureSettled,submit,retry,edit,editComposer,discard,discardFailed,disconnect,setMode,restore,boundary};
}
