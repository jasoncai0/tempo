import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { startDemo } from '../server/main.ts'

const live = process.env.VIKI_LIVE_PCM === '1'
test('Chrome renders streaming PCM on user gesture without opening a microphone', {
  skip:!live && process.env.VIKI_BROWSER_PCM !== '1',timeout:90000
},async t=>{
  const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
  let release
  if (!live) {
    // The last network bytes are withheld until the browser confirms playback.
    t.mock.method(globalThis,'fetch',async(url,init)=>{
      assert.equal(url,'https://api.openai.com/v1/audio/speech')
      assert.equal(JSON.parse(init.body).response_format,'pcm')
      const packet=Buffer.alloc(9600)
      for(let i=0;i<packet.length/2;i++)packet.writeInt16LE(Math.round(4096*Math.sin(i*2*Math.PI*220/24000)),2*i)
      return new Response(new ReadableStream({start(c){
        c.enqueue(packet)
        release=()=>{c.enqueue(packet);c.close()}
      }}))
    })
    process.env.OPENAI_API_KEY='test-only'
  }
  process.env.VIKI_DB=':memory:';process.env.PORT='0'
  const app=await startDemo()
  t.after(()=>app.stop())
  const browser=await chromium.launch({channel:'chrome',executablePath:process.env.CHROME_PATH || undefined,headless:true})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  await page.goto('http://127.0.0.1:'+app.server.address().port+'/api/health')
  await page.setContent('<button>开启播报</button>')
  await page.evaluate(async()=>{
    const {createVoice}=await import('/voice.js')
    window.result={events:[],errors:[],micRequests:0,starts:0}
    navigator.mediaDevices.getUserMedia=()=>{window.result.micRequests++;throw Error('不应打开麦克风')}
    const voice=createVoice({onTrace:e=>window.result.events.push(e),onError:e=>window.result.errors.push(e)})
    document.querySelector('button').onclick=async()=>{
      try {
        await voice.enablePlayback()
        window.result.requested=Date.now()
        window.result.completed=await voice.speak('你好。今天是流式语音测试，请关注第一句的播放时间。',{
          turnId:'pcm-browser',voice:'coral',onPlaybackStart:()=>window.result.starts++
        })
      } catch(e) {window.result.errors.push(e.message)}
    }
  })
  await page.click('button')
  await page.waitForFunction(()=>window.result.starts || window.result.errors.length,null,{timeout:35000})
  const first=await page.evaluate(()=>window.result)
  assert.deepEqual(first.errors,[])
  if (!live) {
    assert.ok(!first.events.some(e=>e.type==='voice.playback.streamEnd'))
    release()
  }
  await page.waitForFunction(()=>window.result.completed!==undefined || window.result.errors.length,null,{timeout:35000})
  const r=await page.evaluate(()=>window.result)
  assert.deepEqual(r.errors,[])
  assert.equal(r.starts,1);assert.equal(r.completed,true);assert.equal(r.micRequests,0)
  const start=r.events.find(e=>e.type==='voice.playback.start'), end=r.events.find(e=>e.type==='voice.playback.streamEnd')
  assert.ok(start && end && start.at<end.at)
  t.diagnostic(JSON.stringify({live,firstPlaybackMs:start.at-r.requested,streamEndMs:end.at-r.requested,micRequests:r.micRequests}))
})
