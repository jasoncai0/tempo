import { createPcmPlayer, speechParts } from './pcm-player.js';
import { createInbox } from './voice-inbox.js';
import { createDetector, microphone } from './voice-audio.js';

async function request(path, body, options = {}) {
  // Streaming reads are paced by the browser's playback clock for backpressure.
  // A full spoken preview may still be playing well past the HTTP connect timeout.
  const timeout=AbortSignal.timeout(options.audio ? 35_000 + body.text.length*900 : 35_000);
  const signal=options.signal ? AbortSignal.any([options.signal,timeout]) : timeout;
  const response = await fetch(path,body===undefined ? {signal} : {
    method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal
  });
  if (!response.ok) {
    const detail=await response.json().catch(()=>({}));
    throw Error(detail.error || '请求失败，请重试。');
  }
  return options.audio ? response.body : response.json();
}

// Record ordered writes before sending them. An interrupted POST may be
// safely retried because the server uses segment IDs and discard tombstones.
function durableWrites(storage,onError) {
  const key='viki.voice.writes.v1';
  let queue;
  try { queue=JSON.parse(storage?.getItem(key)||'[]'); } catch {}
  if (!Array.isArray(queue)) queue=[];
  let running=null;
  function persist() {
    try { storage?.setItem(key,JSON.stringify(queue)); } catch { onError('本机暂时无法保存发言，请保持页面打开。'); }
  }
  function sync() {
    if (running) return running.then(()=>queue.length ? sync() : undefined);
    if (!queue.length) return Promise.resolve();
    running=(async()=>{
      while(queue.length) {
        const entry=queue[0];
        await request('/api/inbox/'+entry.path,entry.body);
        queue.shift(); persist();
      }
    })().finally(()=>{running=null;});
    return running;
  }
  function enqueue(path,body) {
    queue.push({path,body}); persist(); void sync().catch(()=>onError('待提交发言已保留在本机，将在提交时重试同步。'));
  }
  return {sync,save:s=>enqueue('segments',{connectionId:s.connectionId,segments:[s]}),
    discard:ids=>enqueue('discard',{segmentIds:ids})};
}

function encode(frames) {
  const pcm = new Int16Array(frames.reduce((n,f)=>n+f.length,0));
  let offset=0;
  for(const frame of frames) {pcm.set(frame,offset);offset+=frame.length;}
  const bytes=new Uint8Array(pcm.buffer);
  let binary='';
  for(let start=0;start<bytes.length;start+=8192) binary+=String.fromCharCode(...bytes.subarray(start,start+8192));
  return btoa(binary);
}

export function createVoice({
  onDraft, onSubmit, onDelivered, onControl, onGuard, getComposerText, getSendTarget, onStatus = () => {}, onError = () => {}, onTrace = () => {}, onConnection = () => {}, onHoldClosing = () => {}, onHoldSettled = () => {}
} = {}) {
  let storage;
  try { storage=globalThis.localStorage; } catch {}
  const writes=durableWrites(storage,onError);
  const box=createInbox({storage,getComposerText,getSendTarget,onDraft,onSubmit,onDelivered,onControl,onGuard,onStatus,onError,onTrace,onOnset:stopSpeaking,
    correct:async (text,signal)=>(await request('/api/voice/correct',{text},{signal})).text,
    saveSegment:writes.save, discardSegments:writes.discard, beforeSubmit:writes.sync
  });
  let current=null, speaking=null, output=null, binding=null;
  const finishing=new Set();
  let initialization;
  function hydrate() {
    if (!initialization) initialization=(async()=>{
      await writes.sync();
      const {segments,sequence}=await request('/api/inbox/pending');
      box.restore(segments,sequence);
    })().catch(()=>{initialization=null;});
    return initialization;
  }
  void hydrate();

  function stopSpeaking(segmentId) {
    const old=speaking;
    speaking=null;
    if (!old) return;
    old.abort.abort();
    old.player.stop();
    if (old.player.started) onTrace({type:'voice.playback.stopped',connectionId:old.connectionId,turnId:old.turnId,segmentId,at:Date.now()});
  }
  async function enablePlayback() {
    if (!output || output.state==='closed') output=new AudioContext();
    await output.resume();
  }

  function dispose(c) {
    if (c.closed) return;
    c.closed=true;
    c.capture.abort();
    c.abort.abort();
    c.events?.close();
    c.frames.length=0;
    if (c.id) void request('/api/voice/'+c.id+'/close',{}).catch(()=>{});
  }
  function settled(c) {
    if (!finishing.delete(c)) return;
    dispose(c);
    if (c.id) onHoldSettled(c.id);
    c.finished.resolve();
  }
  function close(c, message) {
    if (c.closed) return;
    dispose(c);
    if (current===c) {
      current=null;
      stopSpeaking();
      onConnection(false);
      onStatus('语音已断开');
    }
    if (c.id) box.disconnect(c.id);
    if (c.released) settled(c);
    if (message) onError(message);
  }
  function finishHold(c) {
    if (c.closed || c.awaitingFinal) return;
    c.awaitingFinal=true;
    c.detector.end();
    box.releaseHold(c.id);
    void box.whenCaptureSettled(c.id).then(()=>settled(c));
  }
  function holdCapture() {
    const c=current;
    if (!c) return false;
    c.pushToTalk=true;
    if (c.activeId) box.holdSegment(c.activeId);
    if (c.muted) { c.muted=false;c.mic?.mute(false); }
    return true;
  }
  function releaseCapture() {
    const c=current;
    if (!c?.pushToTalk) return Promise.resolve();
    current=null;
    c.released=true;
    finishing.add(c);
    // Stop physical tracks synchronously. The old ASR connection still owns its final.
    c.capture.abort();
    onConnection(false,{releasedHold:true,connectionId:c.id});
    if (c.connected) finishHold(c);
    else if (!c.frames.length) settled(c);
    return c.finished.promise;
  }
  function transport(c) {
    const packetLimit=150+Math.ceil(c.frames.length/5);
    let packets=[], chunks=[], chunkId=null, posting=false, queuedFrames=0, sequence=0;
    function flushFrames() {
      if(!chunks.length) return;
      packets.push({id:chunkId,audio:encode(chunks)});chunks=[];queuedFrames=0;
    }
    async function flush() {
      if (posting || c.closed || !packets.length) return;
      posting=true;
      try {
        while(packets.length && !c.closed) {
          const batch=packets.splice(0,12);
          await request('/api/voice/'+c.id+'/audio',{sequence:++sequence,packets:batch},{signal:c.abort.signal});
        }
      } catch (e) { if (!c.closed) close(c,e.message); }
      finally {posting=false;}
    }
    return createDetector({
      hold:()=>c.pushToTalk,
      onStart() {
        c.activeId=box.begin(c.id,{pushToTalk:c.pushToTalk,...c.bufferedBinding});
        return c.activeId;
      },
      onChunk(id,frame) {
        chunkId=id; chunks.push(frame); queuedFrames++;
        if (queuedFrames>=5) {flushFrames();void flush();}
        if (packets.length>packetLimit) close(c,'网络太慢，语音上传已中断，请重新连接。');
      },
      onEnd(id) {
        flushFrames(); packets.push({id,end:true}); c.activeId=null; box.end(id);void flush();
      }
    });
  }
  function listen(c) {
    return new Promise((resolve,reject)=>{
      const events=new EventSource('/api/voice/'+c.id+'/events'); c.events=events;
      const timer=setTimeout(()=>reject(Error('等待实时字幕连接超时。')),10000);
      events.onmessage=e=>{
        if (c.closed) return;
        let data;
        try {data=JSON.parse(e.data);} catch {close(c,'接收实时字幕失败，请重新连接。');return;}
        if (data.type==='ready') { clearTimeout(timer);resolve(); }
        else if (data.type==='partial') box.partial(data.id,data.text);
        else if (data.type==='final') box.final(data.id,data.text);
        else if (data.type==='failed') box.fail(data.id);
        else if (data.type==='lost') close(c,data.text);
      };
      events.onerror=()=>{clearTimeout(timer);close(c,'实时字幕连接已断开，请重新连接。');};
      c.abort.signal.addEventListener('abort',()=>{clearTimeout(timer);reject(Error('语音连接已结束。'));},{once:true});
    });
  }
  function connect({pushToTalk=false}={}) {
    if(current) { if (pushToTalk) holdCapture(); return current.ready; }
    const c={abort:new AbortController(),capture:new AbortController(),finished:Promise.withResolvers(),
      id:null,connected:false,pushToTalk,frames:[]};
    current=c; onStatus('正在连接语音');
    c.ready=(async()=>{
      try {
        c.mic=await microphone(frame=>{
          if (c.closed || c.released || c.muted) return;
          if (c.connected) c.detector.push(frame);
          else if (c.pushToTalk) {
            // Keep bounded pre-connection audio and the card visible when it was captured.
            if (!c.frames.length) c.bufferedBinding=structuredClone({binding:binding || {},sendTarget:getSendTarget?.() || {}});
            if (c.frames.length>=1250) { close(c,'等待实时识别时间过长，请重新按住 Fn 发言。');return; }
            c.frames.push(frame);
          }
        },()=>close(c,'麦克风连接已断开。'),c.capture.signal);
        await hydrate();
        if (c.closed) return null;
        const result=await request('/api/voice/start',{},{signal:c.abort.signal});
        c.id=result.connectionId;
        if (c.closed) { void request('/api/voice/'+c.id+'/close',{}).catch(()=>{});return null; }
        await listen(c);
        if (c.closed) return null;
        c.detector=transport(c);
        c.connected=true;
        if (c.released) onHoldClosing(c.id);
        else { onConnection(true);onStatus('语音已连接'); }
        for (const frame of c.frames) c.detector.push(frame);
        c.frames.length=0;c.bufferedBinding=null;
        if (c.released) finishHold(c);
        return c.id;
      } catch(error) {
        if (c.released && c.closed) return null;
        if (!c.closed) close(c,c.released ? error.message : undefined);
        throw error;
      }
    })();
    return c.ready;
  }
  async function speak(text, details = {}) {
    stopSpeaking();
    const context=output?.state==='running' ? output : current?.connected && current.mic.context;
    if (!context || context.state!=='running' || current?.activeId || !text?.trim()) return false;
    const abort=new AbortController(), connectionId=current?.id, turnId=details.turnId;
    const trace=type=>onTrace({type,connectionId,turnId,at:Date.now()});
    const player=createPcmPlayer(context,()=>{
      trace('voice.playback.start');
      details.onPlaybackStart?.();
    });
    const session={abort,connectionId,turnId,player};
    speaking=session;
    try {
      for(const part of speechParts(text)) {
        abort.signal.throwIfAborted();
        if (!part.trim()) continue;
        const body=await request('/api/voice/speech',{text:part,format:'pcm',voice:details.voice || 'coral',turnId},{signal:abort.signal,audio:true});
        if (!body) throw Error('未收到音频流。');
        const reader=body.getReader();
        let bytes=0;
        try {
          for (;;) {
            const packet=await reader.read();
            if(packet.done) break;
            abort.signal.throwIfAborted();
            bytes+=packet.value.length;
            await player.push(packet.value);
          }
        } finally {reader.releaseLock();}
        abort.signal.throwIfAborted();
        if (!bytes) throw Error('音频流为空。');
        await player.endStream();
      }
      abort.signal.throwIfAborted();
      trace('voice.playback.streamEnd');
      return await player.finish();
    } catch(error) {
      if (!abort.signal.aborted) onError('语音播报失败。'+error.message);
      abort.abort(); player.stop();
      return false;
    } finally { if(speaking===session) speaking=null; }
  }
  return {
    toggleCapture(){
      if (!current?.connected) return null;
      current.muted=!current.muted;
      current.mic.mute(current.muted);
      if(current.muted)current.detector.end();
      return !current.muted;
    },
    connect,holdCapture,releaseCapture,enablePlayback,
    disconnect(){
      if (current) close(current);
      for (const c of finishing) close(c);
      stopSpeaking();
      box.disconnect();
    },
    editDraft:box.edit,editComposer:box.editComposer,discardFailed:box.discardFailed,setMode:box.setMode,
    boundary(next){binding=next;box.boundary(next);},
    submit(){current?.detector?.end();return box.submit();},retry:box.retry,
    discard(){current?.detector?.end();box.discard();},speak,stopSpeaking
  };
}
