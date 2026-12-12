import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { handleVoice } from '../server/voice.ts';
import { safeCorrection } from '../public/voice-inbox.js';

// An opt-in network check uses only this synthetic sentence, never microphone input.
test('live speech synthesis, pre-commit transcription deltas, final text and correction', {
  skip:process.env.VIKI_LIVE_VOICE!=='1', timeout:90000
}, async t=>{
  const server=http.createServer((q,r)=>{void handleVoice(q,r,q.url);});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port+'/api/voice';
  const control=new AbortController();
  t.after(()=>{control.abort();server.closeAllConnections();server.close();});
  async function post(path,data) {
    const res=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal:control.signal});
    assert.ok(res.ok,path+' returned '+res.status+(res.ok?'':' '+await res.text())); return res;
  }
  const sentence='请查看这周的项目资料，给玛雅写一封进展邮件，只需要写延期风险。';
  const connection=await (await post('/start',{})).json();
  const prefix='/'+connection.connectionId;
  t.after(()=>fetch(base+prefix+'/close',{method:'POST'}).catch(()=>{}));
  const speech=await post('/speech',{text:sentence});
  const mp3=Buffer.from(await speech.arrayBuffer());
  assert.ok(mp3.length>1000);
  const decode=spawnSync('ffmpeg',['-v','error','-i','pipe:0','-f','s16le','-ac','1','-ar','24000','pipe:1'],{
    input:mp3,maxBuffer:8*1024*1024
  });
  assert.equal(decode.status,0,'ffmpeg is required for this opt-in check');
  const pcm=decode.stdout;
  const stream=await fetch(base+prefix+'/events',{signal:control.signal});
  const transcript={partials:0,beforeCommit:0,firstPartialMs:null,final:''};
  let committed=false, sequence=0, began=performance.now();
  const read=(async()=>{
    const decoder=new TextDecoder(); let pending='';
    for await (const chunk of stream.body) {
      pending+=decoder.decode(chunk,{stream:true}); let end;
      while((end=pending.indexOf('\n\n'))!==-1) {
        const line=pending.slice(0,end); pending=pending.slice(end+2);
        if (!line.startsWith('data: ')) continue;
        const e=JSON.parse(line.slice(6));
        if (e.type==='partial') {
          transcript.partials++; if (!committed) transcript.beforeCommit++;
          transcript.firstPartialMs ??= Math.round(performance.now()-began);
        }
        if (e.type==='final') {transcript.final=e.text;return;}
        if (e.type==='failed'||e.type==='lost') throw Error('Transcription stream '+e.type);
      }
    }
  })();
  read.catch(()=>{});
  const id=crypto.randomUUID();
  for(let offset=0;offset<pcm.length;offset+=4800) {
    const chunk=pcm.subarray(offset,offset+4800);
    await post(prefix+'/audio',{sequence:++sequence,packets:[{id,audio:chunk.toString('base64')}]});
    await delay(100);
  }
  committed=true;
  await post(prefix+'/audio',{sequence:++sequence,packets:[{id,end:true}]});
  await read;
  const correction=await (await post('/correct',{text:'别发给小林'})).json();
  assert.match(safeCorrection('别发给小林',correction.text),/别发给小林/);
  const homophone=await (await post('/correct',{text:'请帮我起草一封右件'})).json();
  assert.match(homophone.text,/起草一封邮件/);
  assert.equal(homophone.status,'corrected');
  t.diagnostic(JSON.stringify({correctedExample:homophone.text,syntheticAudioMs:Math.round(pcm.length/48),mp3Bytes:mp3.length,...transcript}));
  assert.ok(transcript.beforeCommit>0);
  assert.match(transcript.final,/风险/);
});
