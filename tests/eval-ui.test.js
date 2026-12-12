import test from 'node:test'
import assert from 'node:assert/strict'
import { categoryScores, reportScore } from '../public/eval.js'

test('a partial category shows progress without counting unfinished cases as zero', () => {
  const categories = categoryScores([
    {category:'chat', status:'passed', score:100},
    {category:'chat', status:'running', score:null},
    {category:'tools', status:'failed', score:50},
    {category:'tools', status:'error', score:0}
  ])
  assert.deepEqual(categories.get('chat'), {total:2, finished:1, score:null})
  assert.deepEqual(categories.get('tools'), {total:2, finished:2, score:25})
  assert.equal(categories.has('memory'), false)
})

test('the final score preserves zero and stays hidden while running or interrupted', () => {
  assert.equal(reportScore({status:'completed', score:0}), '0')
  assert.equal(reportScore({status:'completed', score:85.5}), '85.5')
  for (const status of ['queued','running','interrupted','error']) {
    assert.equal(reportScore({status, score:42}), '—')
  }
})
