import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { startDemo } from '../server/main.ts';

// Opt-in Mac test. Chrome's actual getUserMedia track reads a looped synthetic
// speech file; the host microphone and the user's business database are unused.
test('Chrome interrupts real TTS on fake microphone onset, then switches one live call from manual to auto', {
  skip:process.env.VIKI_LIVE_BROWSER!=='1',timeout:100000
},async t=>{
  const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright');
  const dir=mkdtempSync(join(tmpdir(),'viki-synthetic-speech-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const aiff=join(dir,'input.aiff'), wav=join(dir,'input.wav');
  execFileSync('say',['-v','Tingting','-o',aiff,'请问，现在的进度怎么样了？']);
  execFileSync('ffmpeg',['-v','error','-i',aiff,'-af','adelay=11000,apad=pad_dur=2','-ac','1','-ar','48000',wav]);
  process.env.VIKI_DB=':memory:'; process.env.PORT='0';
  const app=await startDemo();
  const browser=await chromium.launch({channel:'chrome',executablePath:process.env.CHROME_PATH || undefined,headless:true,args:[
    '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
    '--use-file-for-fake-audio-capture='+wav,'--autoplay-policy=no-user-gesture-required'
  ]});
  t.after(async()=>{await browser.close();await app.stop();});
  const page=await browser.newPage();
  const port=app.server.address().port;
  await page.goto('http://127.0.0.1:'+port+'/api/health');
  await page.setContent('<button id="call">开始语音演示</button>');
  await page.evaluate(async()=>{
    const {createVoice}=await import('/voice.js');
    window.log=[];window.delivered=[];window.errors=[];
    window.voice=createVoice({
      onTrace:e=>window.log.push(e),onDraft:d=>{window.draft=d;},
      onError:e=>window.errors.push(e),
      onSubmit:async m=>{
        const res=await fetch('/api/message',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(m)});
        if(!res.ok) throw Error('本地提交失败');
        window.delivered.push({mode:m.mode,text:m.text,id:m.id});
      }
    });
    window.voice.setMode('manual');
    document.getElementById('call').onclick=async()=>{
      try {
        await window.voice.connect();
        const sentence='我正在查看本周的项目进展以及需要关注的细节，稍后可以根据每份材料核对已经完成的事项和目前存在的风险，你可以随时打断这段回答并继续提问';
        await window.voice.speak(sentence,{turnId:'browser-audio-check'});
      } catch(e){window.errors.push(String(e));}
    };
  });
  await page.click('#call');
  try {
    await page.waitForFunction(()=>window.log.some(e=>e.type==='voice.playback.start'),{},{timeout:30000});
    await page.waitForFunction(()=>window.log.some(e=>e.type==='voice.playback.stopped') &&
      !window.draft.waitingFinal && window.draft.text.includes('进度'),{},{timeout:30000});
    const first=await page.evaluate(()=>({events:window.log,segments:window.draft.segments,delivered:window.delivered}));
    const onset=first.events.find(e=>e.type==='voice.onset'), stopped=first.events.find(e=>e.type==='voice.playback.stopped');
    assert.ok(first.events.find(e=>e.type==='voice.playback.start').at<onset.at);
    assert.ok(stopped.at-onset.at>=0 && stopped.at-onset.at<120);
    assert.equal(first.delivered.length,0);
    assert.match(first.segments.map(s=>s.rawText).join(' '),/进度/);
    await page.evaluate(()=>window.voice.setMode('auto'));
    await page.waitForFunction(()=>window.delivered.some(m=>m.mode==='auto'),{},{timeout:45000});
    await page.evaluate(async()=>{window.voice.disconnect();await window.voice.submit();});
    const result=await page.evaluate(()=>({calls:window.delivered,errors:window.errors,events:window.log}));
    assert.deepEqual(result.calls.map(m=>m.mode),['auto','manual']);
    assert.equal(new Set(result.calls.map(m=>m.id)).size,2);
    assert.ok(result.calls.every(m=>m.text.includes('进度')));
    t.diagnostic(JSON.stringify({bargeInMs:stopped.at-onset.at,playbackBeforeInterruptMs:stopped.at-first.events.find(e=>e.type==='voice.playback.start').at,
      messages:result.calls.map(m=>({mode:m.mode,text:m.text})),finalSegments:result.events.filter(e=>e.type==='voice.final').length,errors:result.errors}));
  } catch(error) {
    t.diagnostic(JSON.stringify(await page.evaluate(()=>({events:window.log,errors:window.errors,delivered:window.delivered,draft:window.draft}))));
    throw error;
  } finally {await page.evaluate(()=>window.voice.disconnect()).catch(()=>{});}
});
