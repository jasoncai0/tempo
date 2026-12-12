import test from 'node:test';
import assert from 'node:assert/strict';
import {createDecisionModel} from '../server/model.ts';

test('uses ephemeral Responses requests and extracts a JSON decision', async () => {
  let request;
  const decide=createDecisionModel({apiKey:'test',fetchImpl:async (url,options)=>{
    request=JSON.parse(options.body);
    return Response.json({output:[{type:'message',content:[{type:'output_text',text:'{"intent":"chat"}'}]}]});
  }});
  assert.deepEqual(await decide({kind:'route',instructions:'Classify',input:{text:'Hello'}}),{intent:'chat'});
  assert.equal(request.store,false);
  assert.equal(request.text.format.type,'json_object');
  assert.ok(request.input.some(message=>message.role==='developer' && /json/i.test(message.content)));
});

test('never includes upstream error text or credentials in a returned error',async()=>{
  const decide=createDecisionModel({apiKey:'test',fetchImpl:async()=>Response.json({error:{message:'PRIVATE-MESSAGE'}},{status:401})});
  await assert.rejects(decide({kind:'route',instructions:'classify',input:{text:'Hi'}}),e=>e.message.includes('401')&&!e.message.includes('PRIVATE'));
});
