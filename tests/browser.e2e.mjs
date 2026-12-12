// Opt-in browser acceptance run. The server and simulated mailbox are isolated.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {startDemo} from '../server/main.ts';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.VIKI_PLAYWRIGHT || 'playwright');
const audioFile = process.env.VIKI_TEST_WAV;
process.env.VIKI_DB=':memory:';
process.env.PORT='0';
process.env.VIKI_STEP_MS='400';
const app=await startDemo();
const url='http://127.0.0.1:'+app.server.address().port;
const browser=await chromium.launch({
  executablePath:process.env.CHROME_PATH || undefined, headless:true,
  args:audioFile?['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream',
    '--use-file-for-fake-audio-capture='+resolve(audioFile),'--autoplay-policy=no-user-gesture-required']:[]
});
const errors=[];
const page=await browser.newPage({viewport:{width:1350,height:930},permissions:['microphone']});
page.on('pageerror',e=>errors.push(e.message));
const state=async()=>await (await fetch(url+'/api/state')).json();
async function waitFor(check,timeout=90000){
  const start=Date.now(); let latest;
  do {
    latest=await state();
    if(check(latest))return latest;
    await page.waitForTimeout(120);
  } while(Date.now()-start<timeout);
  throw Error('浏览器验收超时 '+JSON.stringify({
    tasks:latest.tasks.map(t=>[t.recipient,t.status,t.revision]),
    last:latest.messages.at(-1)?.text,notice:await page.locator('#notice-text').textContent(),
    status:await page.locator('#voice-status').textContent(),
    voiceEvents:latest.trace.filter(x=>x.type.startsWith('voice.')).map(x=>x.type),errors
  }));
}
async function typeMessage(text){
  await page.locator('#message-input').fill(text);
  await page.locator('#send-text').click();
}
try{
  await page.goto(url);
  await page.waitForFunction(()=>document.querySelector('#service-status')?.textContent.includes('已连接') ||
    !document.querySelector('#service-status')?.textContent.includes('正在连接'));
  if(process.env.VIKI_SCREENSHOT)await page.screenshot({path:process.env.VIKI_SCREENSHOT, fullPage:true});
  const mode=page.locator('[data-mode="manual"]');
  await mode.click();await page.waitForFunction(()=>document.querySelector('[data-mode="manual"]').getAttribute('aria-pressed')==='true');
  let s;
  if(audioFile){
    // Use microphone capture with an explicit synthetic WAV, never the user's microphone.
    await page.locator('#voice-connect').click();
    await waitFor(s=>s.trace.some(e=>e.type==='voice.final'));
    await page.waitForTimeout(1800);
    assert.equal((await state()).messages.filter(m=>m.role==='user').length,0,'manual mode waits for explicit submit');
    assert.ok((await page.locator('#message-input').inputValue()).trim());
    await page.locator('#send-text').click();
    await waitFor(s=>s.trace.some(e=>e.type==='voice.playback.start'));
    await page.locator('[data-mode="auto"]').click();
  } else {
    await page.locator('[data-mode="auto"]').click();
    await typeMessage('请使用示例项目资料，给 Maya 写一封进展邮件');
  }
  s=await waitFor(s=>s.tasks.some(t=>t.status==='draft'));
  assert.equal(s.sent.length,0);
  assert.match(s.tasks[0].body,/两天/);
  await typeMessage('改给 Leo，只写风险');
  s=await waitFor(s=>s.tasks[0]?.status==='draft' && s.tasks[0]?.recipient==='Leo');
  const draft=page.locator('#task-list .task-item').filter({hasText:'草稿就绪'});
  await draft.getByText('leo@example.test',{exact:false}).waitFor({timeout:4000});
  await draft.getByRole('button',{name:'确认发送',exact:true}).click();
  s=await waitFor(s=>s.sent.length===1);
  assert.equal(s.sent[0].recipient,'Leo');
  assert.match(s.sent[0].body,/两天/);assert.doesNotMatch(s.sent[0].body,/登录改版/);
  if(audioFile){
    const types=new Set(s.trace.map(e=>e.type));
    for(const name of ['voice.onset','voice.partial','voice.final','voice.submit','voice.playback.start'])
      assert.ok(types.has(name),'缺少真实浏览器事件 '+name);
    await page.locator('#voice-connect').click();
    // A fresh browser capture starts the fixture again, now in automatic mode.
    await page.reload();
    await page.locator('[data-mode="auto"]').click();
    const count=s.messages.filter(m=>m.role==='user').length;
    await page.locator('#voice-connect').click();
    s=await waitFor(s=>s.messages.filter(m=>m.role==='user').length>count && s.trace.some(e=>e.type==='voice.submit' && e.mode==='auto'));
    assert.equal(s.sent.length,1);
    await page.locator('#voice-connect').click();
  }
  await page.getByRole('button',{name:/模拟邮箱/}).first().click();
  assert.ok((await page.getByRole('dialog').innerText()).includes('Leo'));
  await page.locator('#close-dialog').click();
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),'mobile horizontal overflow');
  assert.deepEqual(errors,[]);
  console.log('浏览器验收通过',JSON.stringify({audio:!!audioFile,mail:s.sent.length,recipient:s.sent[0].recipient,
    voiceEvents:s.trace.filter(e=>e.type.startsWith('voice.')).map(e=>e.type),pageErrors:errors.length}));
}finally{
  await browser.close();
  await app.stop();
}
