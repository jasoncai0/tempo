import test from 'node:test';
import assert from 'node:assert/strict';
import { createDemoHttp } from '../server/http.ts';

async function fixture(t) {
  const messages = [], actions = [];
  const engine = {
    snapshot: () => ({messages, tasks: []}),
    submit: async m => messages.push(m),
    act: async a => actions.push(a),
    disconnect: () => {}
  };
  const {server, close} = createDemoHttp({engine, handleVoice: async () => false});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(close);
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body, extra = {}) => fetch(base + path, {
    method:'POST', headers:{'content-type':'application/json', ...extra}, body:JSON.stringify(body)
  });
  return {base, post, messages, actions};
}

test('serves the web entry point and validates user messages', async t => {
  const {base, post, messages} = await fixture(t);
  assert.equal((await fetch(base + '/')).status, 200);
  assert.equal((await post('/api/message', {id:'empty', text:'  '})).status, 400);
  assert.equal((await post('/api/message', {id:'turn-1', text:'你好'})).status, 200);
  assert.equal(messages.length, 1);
});

test('rejects foreign origins, unknown actions and non-JSON mutation inputs', async t => {
  const {base, post, actions} = await fixture(t);
  assert.equal((await post('/api/action', {type:'approve',approvalId:'a'}, {origin:'https://example.org'})).status, 403);
  assert.equal((await post('/api/action', {type:'override_task'})).status, 400);
  assert.equal((await fetch(base + '/api/action',{method:'POST',body:'type=approve'})).status, 415);
  assert.equal((await fetch(base + '/server/model.ts')).status, 404);
  assert.equal(actions.length, 0);
});

test('orders speech guards and forbids an approval while any input is pending', async t => {
  const {post, actions} = await fixture(t);
  const guard = (active, sequence) => post('/api/guard', {clientId:'tab1', active, sequence});
  await guard(true,2);
  await guard(false,1);
  assert.equal((await post('/api/action',{type:'approve',approvalId:'a'})).status,409);
  await guard(false,3);
  assert.equal((await post('/api/action',{type:'approve',approvalId:'a'})).status,200);
  assert.equal(actions.filter(a=>a.type==='approve').length, 1);
});

test('the trace panel can clear the pending simulated rejection', async t => {
  const {post, actions} = await fixture(t);
  assert.equal((await post('/api/action',{type:'clearSimulatedFailure'})).status,200);
  assert.equal(actions[0].type,'clearSimulatedFailure');
});
