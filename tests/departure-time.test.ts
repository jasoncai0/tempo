import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {createEngine} from '../server/engine.ts'

function session(t) {
  const db=new DatabaseSync(':memory:')
  const engine=createEngine({db,decide:async()=>({intent:'chat',reply:'最晚 8:55 出发。'})})
  t.after(()=>{engine.close();db.close()})
  return async(text:string)=>{
    const id=randomUUID()
    await engine.submit({id,text})
    return engine.snapshot().messages.find(m=>m.turnId===id&&m.role==='assistant')!.text
  }
}

test('departure arithmetic uses the supplied arrival, travel and buffer, and remembers which duration changed',async t=>{
  const say=session(t)
  assert.match(await say('上午十点要到图书馆，路上三十五分钟，还想提前十分钟到。我最晚几点出门？'),/09:15/)
  assert.match(await say('如果路上多花十分钟，其余都一样呢？'),/09:05/)
  assert.match(await say('如果路上少花五分钟呢？'),/09:10/)
})

test('different clock times, Arabic and Chinese amounts, and crossing midnight use minute arithmetic',async t=>{
  const say=session(t)
  assert.match(await say('我下午三点半到机场，车程四十分钟，想提前一刻钟到，几点出发？'),/14:35/)
  assert.match(await say('如果车程改成半小时呢？'),/14:45/)
  assert.match(await say('00:10 要到车站，路上 25 分钟，几点出门？'),/前一天.*23:45/)
})

test('an unrelated time question cannot inherit the preceding travel assumptions',async t=>{
  const say=session(t)
  await say('下午三点到机场，路上30分钟，几点出发？')
  await say('你好')
  assert.doesNotMatch(await say('如果路上多花十分钟呢？'),/14:20/)
})
