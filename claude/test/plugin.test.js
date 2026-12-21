const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const SOURCE = readFileSync(path.join(__dirname, '../src/plugin/index.js'), 'utf8');
const ORG='11111111-1111-4111-8111-111111111111', OTHER='22222222-2222-4222-8222-222222222222';
const CHAT='33333333-3333-4333-8333-333333333333', HUMAN='44444444-4444-4444-8444-444444444444', LEAF='55555555-5555-4555-8555-555555555555';
const CODE='cse_example123', BASE='/api/organizations/'+ORG, DETAIL=BASE+'/chat_conversations/'+CHAT+'?tree=True&rendering_mode=messages&render_all_tools=true';
const POST=BASE+'/chat_conversations/'+CHAT+'/completion', CDETAIL='/v1/code/sessions/'+CODE, CPOST=CDETAIL+'/events';
const CREATE='POST '+BASE+'/chat_conversations', ROOT='00000000-0000-4000-8000-000000000000';
const completionStream=init=>({status:200,text:async()=> 'event: message_start\ndata: '+JSON.stringify({type:'message_start',message:{uuid:JSON.parse(init.body).turn_message_uuids.assistant_message_uuid}})+'\n\ndata: {"type":"message_stop"}\n\n'});
const chat=()=>({uuid:CHAT,name:'Planning',model:'claude-test-model',current_leaf_message_uuid:LEAF,chat_messages:[
  {uuid:HUMAN,sender:'human',text:'first',parent_message_uuid:'00000000-0000-4000-8000-000000000000'},
  {uuid:LEAF,sender:'assistant',content:[{type:'text',text:'reply'}],parent_message_uuid:HUMAN},
  {uuid:OTHER,sender:'assistant',text:'unselected branch',parent_message_uuid:HUMAN}]});
const json=(value,status=200)=>({status,json:async()=>value,text:async()=>JSON.stringify(value)});
const MCP_SERVERS=BASE+'/mcp/remote_servers_with_connection';
function fixture(overrides={}, nowFn) {
  const calls=[],errors=[],storage=new Map();let action,config,source;
  const routes={
    'GET /api/organizations':()=>json([{uuid:ORG,name:'Personal'}]),
    'GET /api/account':()=>json({settings:{}}),
    ['GET '+MCP_SERVERS]:()=>json([]),
    ['GET '+BASE+'/chat_conversations?limit=100']:()=>json([chat()]),
    'GET /v1/code/sessions?limit=100':()=>json({data:[{id:CODE,title:'CoreApp'}],next_cursor:null}),
    ['GET '+DETAIL]:()=>json(chat()),
    ['GET '+CDETAIL]:()=>json({id:CODE,title:'CoreApp',status:'active',environment_kind:'bridge',connection_status:'connected'}),
    ['POST '+POST]:completionStream,
    ['POST '+CPOST]:()=>json({results:[{event_id:'evt-1',sequence_num:'3',duplicate:false}]}),...overrides};
  const Clock=nowFn?{now:nowFn,parse:Date.parse}:Date;
  const sandbox={Date:Clock,Uint8Array,Math,JSON,console:{error:m=>errors.push(String(m))},fetch:async(url,init)=>{
    assert.ok(url.startsWith('https://claude.ai/'));const key=init.method+' '+url.slice('https://claude.ai'.length);
    calls.push({key,init});const handler=routes[key]||(routes.fallback&&routes.fallback(key,init));assert.ok(handler,'unexpected '+key);return handler(init);
  },Pebble:{secureStorage:{getItem:async k=>storage.get(k),setItem:async(k,v)=>storage.set(k,v),removeItem:async k=>storage.delete(k)},
    registerActionHandler:fn=>action=fn,registerConfigHandler:fn=>config=fn,registerSourceHandler:fn=>source=fn}};
  vm.runInNewContext(SOURCE,sandbox);
  const configCall=m=>new Promise(resolve=>config(m,resolve));
  return {calls,errors,storage,routes,sandbox,config:configCall,connect:()=>configCall({type:'connect',session_key:'secret-cookie'}),
    action:(name,args={})=>new Promise(resolve=>action({action:name,args},{ok:r=>resolve({ok:true,...r}),error:(code,message)=>resolve({code,message})})),
    source:(item='configured')=>new Promise(resolve=>source({category:'agent',item},{data:resolve,error:(code,message)=>resolve({code,message})}))};
}
const sendChat=f=>f.action('send_to_agent',{chat_id:'chat:'+CHAT,message:'hello 世界'});
const useDefault=f=>f.config({type:'mode',mode:'default_chat'});
// Routes for a conversation the plugin creates itself: its id is only known from the create body.
function newChatRoutes(f){
  f.routes[CREATE]=init=>json({uuid:JSON.parse(init.body).uuid,name:''});
  f.routes.fallback=(key,init)=>key.startsWith('POST '+BASE+'/chat_conversations/')&&key.endsWith('/completion')?completionStream:null;
}
const sendCode=f=>f.action('send_to_agent',{chat_id:'code:'+CODE,message:'run tests'});
const posts=f=>f.calls.filter(c=>c.key.startsWith('POST'));

test('sign-in verifies membership and only secure storage contains credentials',async()=>{
  const f=fixture();const r=await f.connect();assert.equal(r.organization,ORG);assert.ok(!JSON.stringify(r).includes('secret-cookie'));
  assert.equal(JSON.parse([...f.storage.values()][0]).cookie,'secret-cookie');assert.equal(f.calls[0].init.headers.Cookie,'sessionKey=secret-cookie');
  await f.config({type:'disconnect'});assert.equal(f.storage.size,0);assert.equal((await f.source()).instances[0].properties.configured.boolean.value,false);
});
test('multiple organizations require selection; switching clears default',async()=>{
  const f=fixture({'GET /api/organizations':()=>json([{uuid:ORG,name:'A'},{uuid:OTHER,name:'B'}])});assert.equal((await f.connect()).organization,null);
  assert.equal((await f.source('chats')).code,'INVALID_ARGS');assert.ok((await f.config({type:'organization',id:CHAT})).error);
  await f.config({type:'organization',id:ORG});await f.config({type:'select',session_id:'chat:'+CHAT});assert.equal((await f.config({type:'organization',id:OTHER})).selected,null);
});
test('malformed cookies are rejected before network access',async()=>{
  for(const cookie of ['',null,'secret; evil=yes','secret\r\nX: evil','a'.repeat(16385)]){
    const f=fixture();assert.ok((await f.config({type:'connect',session_key:cookie})).error);assert.equal(f.calls.length,0);
  }
});
test('list pages preserve cursors and distinguish chat from code',async()=>{
  const f=fixture();await f.connect();assert.equal((await f.config({type:'list'})).sessions[0].session_id,'chat:'+CHAT);
  f.routes['GET /v1/code/sessions?limit=100']=()=>json({data:[{id:CODE,title:'CoreApp'}],next_cursor:'next/page'});
  f.routes['GET /v1/code/sessions?limit=100&cursor=next%2Fpage']=()=>json({data:[],next_cursor:null});
  const b=await f.config({type:'list',kind:'code'});assert.equal(b.next_cursor,'next/page');
  await f.config({type:'list',kind:'code',cursor:b.next_cursor});const h=f.calls.at(-1).init.headers;
  assert.equal(h['x-organization-uuid'],ORG);assert.equal(h['anthropic-client-platform'],'web_claude_ai');assert.equal(h.Cookie,'sessionKey=secret-cookie; lastActiveOrg='+ORG);
});
test('supports paginated chat list envelopes',async()=>{
  const f=fixture({['GET '+BASE+'/chat_conversations?limit=100']:()=>json({conversations:[chat()],cursor:'next'})});await f.connect();
  assert.equal((await f.config({type:'list'})).next_cursor,'next');
});
test('chat send uses current branch and correlated UUIDs, not the last array message',async()=>{
  const f=fixture();await f.connect();await useDefault(f);await f.config({type:'select',session_id:'chat:'+CHAT});
  assert.equal((await f.source()).instances[0].properties.name.shortText.text,'Planning');
  const r=await f.action('send_to_agent',{message:'hello 世界'});assert.equal(r.ok,true);const b=JSON.parse(posts(f)[0].init.body);
  assert.equal(b.parent_message_uuid,LEAF);assert.equal(b.prompt,'hello 世界 ⌚');assert.equal(b.turn_message_uuids.human_message_uuid,r.message_id);
  assert.notEqual(b.turn_message_uuids.human_message_uuid,b.turn_message_uuids.assistant_message_uuid);assert.equal(b.create_conversation_params,undefined);
  assert.equal(posts(f)[0].init.headers['Content-Type'],'application/json; charset=utf-8');
});
test('Code send uses wrapped stream-json events',async()=>{
  const f=fixture();await f.connect();const r=await sendCode(f);assert.equal(r.ok,true);const b=JSON.parse(posts(f)[0].init.body);
  assert.equal(b.session_id,CODE);assert.equal(b.events[0].payload.type,'user');assert.equal(b.events[0].payload.message.content[0].text,'run tests ⌚');assert.equal(b.events[0].payload.uuid,r.message_id);
});
test('a sent message reports MessageSent with the conversation as its contact',async()=>{
  const f=fixture();await f.connect();const semantic=r=>JSON.parse(r.semanticResult);
  assert.deepEqual(semantic(await sendChat(f)),{type:'MESSAGE_SENT',recipientName:'Planning',text:'hello 世界 ⌚',contactId:'chat:'+CHAT});
  assert.deepEqual(semantic(await sendCode(f)),{type:'MESSAGE_SENT',recipientName:'CoreApp',text:'run tests ⌚',contactId:'code:'+CODE});
  assert.equal((await f.action('send_to_agent',{chat_id:'nope:x',message:'hello'})).semanticResult,undefined);
});
test('offline and archived Code sessions cannot receive messages',async()=>{
  for(const extra of [{connection_status:'disconnected'},{status:'archived'}]){
    const f=fixture({['GET '+CDETAIL]:()=>json({id:CODE,environment_kind:'bridge',connection_status:'connected',...extra})});await f.connect();assert.ok(!(await sendCode(f)).ok);assert.equal(posts(f).length,0);
  }
});
test('mismatched IDs, missing leaf and busy chat never produce a send',async()=>{
  for(const mutate of [c=>({...c,uuid:OTHER}),c=>({...c,current_leaf_message_uuid:HUMAN}),c=>({...c,is_streaming:true}),c=>({...c,current_leaf_message_uuid:null})]){
    const f=fixture({['GET '+DETAIL]:()=>json(mutate(chat()))});await f.connect();assert.ok(!(await sendChat(f)).ok);assert.equal(posts(f).length,0);
  }
});
test('cyclic branch fails closed',async()=>{
  const c=chat();c.chat_messages[0].parent_message_uuid=LEAF;const f=fixture({['GET '+DETAIL]:()=>json(c)});await f.connect();assert.ok(!(await sendChat(f)).ok);assert.equal(posts(f).length,0);
});
test('malformed success, 5xx and network failure report uncertainty without retry',async()=>{
  for(const handler of [()=>json({}),()=>json({},500),()=>{throw new Error('secret-cookie upstream');}]){
    const f=fixture({['POST '+CPOST]:handler});await f.connect();const r=await sendCode(f);assert.match(r.message,/uncertain/);assert.ok(!r.message.includes('secret-cookie'));assert.equal(posts(f).length,1);
  }
});
test('401, 403 and 429 remain distinct and do not retry sends',async()=>{
  for(const [status,code] of [[401,'AUTH_REQUIRED'],[403,'PERMISSION_DENIED'],[429,'RATE_LIMITED']]){
    const f=fixture({['POST '+CPOST]:()=>json({secret:'secret-cookie'},status)});await f.connect();assert.equal((await sendCode(f)).code,code);assert.equal(posts(f).length,1);
  }
});
test('HTML success is not delivery confirmation',async()=>{
  const f=fixture({['POST '+POST]:()=>({status:200,text:async()=>'<html>Sign in</html>'})});await f.connect();assert.match((await sendChat(f)).message,/uncertain/);assert.equal(posts(f).length,1);
});
test('persisted human UUID confirms delivery when SSE shape changes',async()=>{
  const f=fixture();await f.connect();f.routes['POST '+POST]=init=>{
    const id=JSON.parse(init.body).turn_message_uuids.human_message_uuid;
    f.routes['GET '+DETAIL]=()=>json({...chat(),chat_messages:[...chat().chat_messages,{uuid:id,sender:'human',text:'hello 世界'}]});return {status:200,text:async()=> 'data: {}\n\n'};
  };assert.equal((await sendChat(f)).ok,true);assert.equal(posts(f).length,1);
});
test('path injection, empty messages and oversized messages fail validation',async()=>{
  const f=fixture();await f.connect();for(const args of [{chat_id:'code:../../secret',message:'x'},{chat_id:'chat:https://evil.test',message:'x'},{message:''},{message:'   '},{message:'x'.repeat(16001)}]){
    assert.equal((await f.action('send_to_agent',args)).code,'INVALID_ARGS');
  }assert.equal(posts(f).length,0);
});
test('overlapping sends issue only one POST',async()=>{
  const f=fixture();await f.connect();let release,started;const ready=new Promise(resolve=>started=resolve);
  f.routes['POST '+CPOST]=()=>new Promise(resolve=>{release=()=>resolve(json({results:[{event_id:'evt'}]}));started();});
  const first=sendCode(f);await ready;assert.equal((await sendCode(f)).code,'INVALID_ARGS');release();assert.equal((await first).ok,true);assert.equal(posts(f).length,1);
});

test('a reply still streaming is confirmed by the saved turn, not by waiting for the whole reply',async()=>{
  // CoreApp's fetch only resolves once the reply has streamed; a long turn outlasts the host's 20 s limit (MOB-17384).
  const f=fixture();await f.connect();let reads=0;
  f.routes['POST '+POST]=()=>new Promise(()=>{});
  // As claude.ai saved one on November 18, 2026: a server uuid, empty text, the prompt in content.
  const SAVED='01a1ecce-ffc0-7c9e-b357-5d36760b6282',said=t=>[{type:'text',text:t,citations:[]}];
  f.routes['GET '+DETAIL]=()=>++reads<3?json(chat()):json({...chat(),chat_messages:[...chat().chat_messages,
    {uuid:HUMAN.replace('4444','7777'),sender:'human',text:'',content:said('hello 世界 ⌚'),parent_message_uuid:HUMAN},
    {uuid:OTHER.replace('2222','6666'),sender:'human',text:'',content:said('something else'),parent_message_uuid:LEAF},
    {uuid:SAVED,sender:'human',text:'',content:said('hello 世界 ⌚'),parent_message_uuid:LEAF}]});
  const r=await sendChat(f);assert.equal(r.ok,true);assert.equal(r.message_id,SAVED);assert.equal(posts(f).length,1);
});
test('a refused POST and a turn that predates the send never count as the saved turn',async()=>{
  const said=t=>[{type:'text',text:t}],OLD='01a1ecce-ffc0-7c9e-b357-5d36760b6282';
  // Rejected while a read shows a matching turn: the rejection wins.
  const f=fixture({['POST '+POST]:()=>({status:409,json:async()=>{
    await new Promise(resolve=>setImmediate(resolve));
    return {};
  }})});await f.connect();let reads=0;
  f.routes['GET '+DETAIL]=()=>++reads<2?json(chat()):json({...chat(),chat_messages:[...chat().chat_messages,{uuid:OLD,sender:'human',text:'',content:said('hello 世界 ⌚'),parent_message_uuid:LEAF}]});
  assert.match((await sendChat(f)).message,/conflict/i);
  // The same turn already there before sending (an older branch) is not this send's: uncertain, one POST.
  const g=fixture({['POST '+POST]:()=>({status:200,text:async()=>'data: {}\n\n'})});await g.connect();
  g.routes['GET '+DETAIL]=()=>json({...chat(),chat_messages:[...chat().chat_messages,{uuid:OLD,sender:'human',text:'',content:said('hello 世界 ⌚'),parent_message_uuid:LEAF}]});
  const r=await sendChat(g);assert.match(r.message,/uncertain/);assert.equal(posts(g).length,1);
});
test('current Claude server-assigned UUIDs confirm a completed response stream',async()=>{
  const f=fixture({['POST '+POST]:()=>({status:200,text:async()=>
    'data: '+JSON.stringify({type:'message_start',message:{role:'assistant',uuid:OTHER,parent_uuid:HUMAN}})+'\n\ndata: {"type":"message_stop"}\n\n'})});
  await f.connect();const r=await sendChat(f);assert.equal(r.ok,true);assert.equal(r.message_id,HUMAN);assert.equal(posts(f).length,1);
});
test('truncated and error streams do not confirm server-assigned IDs',async()=>{
  for(const tail of ['', 'data: {"type":"error"}\n\ndata: {"type":"message_stop"}\n\n']){
    const f=fixture({['POST '+POST]:()=>({status:200,text:async()=>
      'data: '+JSON.stringify({type:'message_start',message:{role:'assistant',uuid:OTHER,parent_uuid:HUMAN}})+'\n\n'+tail})});
    await f.connect();assert.match((await sendChat(f)).message,/uncertain/);
  }
});

test('Code detail accepts the current response_shape wrapper and still checks identity',async()=>{
  const f=fixture({['GET '+CDETAIL]:()=>json({response_shape:{id:CODE,title:'Code',status:'active',environment_kind:'anthropic_cloud'}})});
  await f.connect();assert.equal((await sendCode(f)).ok,true);
  f.routes['GET '+CDETAIL]=()=>json({response_shape:{id:'cse_other'}});
  assert.ok(!(await sendCode(f)).ok);assert.equal(posts(f).length,1);
});

test('nicknames persist without changing the default and route case-insensitively',async()=>{
  const f=fixture();await f.connect();await useDefault(f);await f.config({type:'select',session_id:'chat:'+CHAT});
  const r=await f.config({type:'save_session',session_id:'code:'+CODE,nickname:' Work ',makeDefault:false});
  assert.equal(r.selected.session_id,'chat:'+CHAT);
  assert.equal((await f.action('send_to_agent',{chat_id:'wOrK',message:'hello'})).session_id,'code:'+CODE);
  assert.equal((await f.config({type:'list',kind:'code'})).sessions[0].nickname,'Work');
  await f.config({type:'save_session',session_id:'code:'+CODE,nickname:'Work',makeDefault:true});
  assert.equal((await f.action('send_to_agent',{message:'hello'})).session_id,'code:'+CODE);
  assert.equal((await f.source()).instances[0].properties.name.shortText.text,'Work');
});
test('nicknames move between sessions, can be cleared, and reject oversized names',async()=>{
  const f=fixture();await f.connect();
  await f.config({type:'save_session',session_id:'chat:'+CHAT,nickname:'Work'});
  await f.config({type:'save_session',session_id:'code:'+CODE,nickname:'work'});
  assert.equal((await f.config({type:'list',kind:'chat'})).sessions[0].nickname,'');
  assert.ok((await f.config({type:'save_session',session_id:'code:'+CODE,nickname:'a'.repeat(41)})).error);
  await f.config({type:'save_session',session_id:'code:'+CODE,nickname:''});
  assert.equal((await f.config({type:'list',kind:'code'})).sessions[0].nickname,'');
});
test('title routing searches both kinds and all pages, skips archived, and picks the latest message on a tie',async()=>{
  const f=fixture();await f.connect();
  assert.equal((await f.action('send_to_agent',{chat_id:'planning',message:'hello'})).session_id,'chat:'+CHAT);
  f.routes['GET '+BASE+'/chat_conversations?limit=100']=()=>json([{...chat(),updated_at:'2026-11-28T10:00:00Z'}]);
  f.routes['GET /v1/code/sessions?limit=100']=()=>json({data:[],next_cursor:'next'});
  // updated_at is newer than the chat but last_event_at (the last message) is older: the chat wins.
  f.routes['GET /v1/code/sessions?limit=100&cursor=next']=()=>json({data:[{id:CODE,title:'Planning too',last_event_at:'2026-11-28T09:00:00Z',updated_at:'2026-11-28T11:00:00Z'},
    {id:'cse_arch',title:'Planning archived',status:'archived',last_event_at:'2026-11-28T12:00:00Z'}]});
  assert.equal((await f.action('send_to_agent',{chat_id:'planning',message:'hello'})).session_id,'chat:'+CHAT);
  f.routes['GET '+BASE+'/chat_conversations?limit=100']=()=>json([{...chat(),updated_at:'2026-11-28T08:00:00Z'}]);
  assert.equal((await f.action('send_to_agent',{chat_id:'planning',message:'hello'})).session_id,'code:'+CODE);
  assert.equal((await f.action('send_to_agent',{chat_id:'Planning too',message:'hello'})).session_id,'code:'+CODE);
  // Archived sessions and chats are never found by name.
  const before=posts(f).length;
  assert.match((await f.action('send_to_agent',{chat_id:'Planning archived',message:'hello'})).message,/No Claude chat matches/);
  f.routes['GET '+BASE+'/chat_conversations?limit=100']=()=>json([{...chat(),is_archived:true}]);
  f.routes['GET /v1/code/sessions?limit=100&cursor=next']=()=>json({data:[]});
  assert.match((await f.action('send_to_agent',{chat_id:'planning',message:'hello'})).message,/No Claude chat matches/);
  assert.equal(posts(f).length,before);
});
test('nickname ambiguity and malformed destinations fail without sending',async()=>{
  const f=fixture();await f.connect();
  await f.config({type:'save_session',session_id:'chat:'+CHAT,nickname:'work one'});
  await f.config({type:'save_session',session_id:'code:'+CODE,nickname:'work two'});
  for(const args of [{chat_id:'work'},{chat_id:5}]) {
    assert.equal((await f.action('send_to_agent',{...args,message:'hello'})).code,'INVALID_ARGS');
  }
  assert.equal(posts(f).length,0);
});
test('old connection state keeps sign-in and default; nicknames stay organization-scoped',async()=>{
  const f=fixture();await f.connect();await useDefault(f);await f.config({type:'select',session_id:'chat:'+CHAT});
  assert.equal((await f.action('send_to_agent',{message:'hello'})).ok,true);
  await f.config({type:'save_session',session_id:'chat:'+CHAT,nickname:'personal'});
  f.routes['GET /api/organizations']=()=>json([{uuid:ORG,name:'Personal'},{uuid:OTHER,name:'Work'}]);
  await f.config({type:'organization',id:OTHER});
  assert.equal(JSON.parse(f.storage.get('claude.connection.v1')).cookie,'secret-cookie');
  await f.config({type:'organization',id:ORG});
  assert.equal((await f.config({type:'list',kind:'chat'})).sessions[0].nickname,'personal');
});
test('existing chat reads the branch after tool discovery and stops if a reply has started',async()=>{
  let streaming=false;
  const f=fixture({
    ['GET '+MCP_SERVERS]:()=>{streaming=true;return json([]);},
    ['GET '+DETAIL]:()=>json({...chat(),is_streaming:streaming}),
  });
  await f.connect();
  assert.match((await sendChat(f)).message,/Wait for Claude/);
  assert.equal(posts(f).length,0);
});
test('conflict reports exclude free text and identifiers and stay within the selected organization',async()=>{
  const f=fixture({
    'GET /api/organizations':()=>json([{uuid:ORG,name:'A'},{uuid:OTHER,name:'B'}]),
    ['POST '+POST]:()=>json({error:{code:'req_private',type:'secret-cookie',message:'private prompt'}},409),
  });
  await f.connect();await f.config({type:'organization',id:ORG});
  const r=await sendChat(f);
  const report=(await f.config({type:'status'})).lastConflict;
  assert.match(report,/no error code/);
  assert.doesNotMatch(report+r.message,/private|secret-cookie/);
  assert.equal((await f.config({type:'organization',id:OTHER})).lastConflict,null);
  await f.config({type:'organization',id:ORG});
  f.sandbox.Pebble.secureStorage.setItem=async()=>{throw new Error('disk full');};
  assert.match((await sendChat(f)).message,/HTTP 409/);
});
test('409 reports conflict, logs scrubbed reason, and does not retry a send',async()=>{
  const headers=h=>({get:n=>h[n.toLowerCase()]??null});
  const f=fixture({['POST '+POST]:()=>({...json({type:'error',error:{type:'conflict_error',code:'pending_tool',message:'Busy on '+LEAF+' and toolu_abc123\nFORGED: line'}},409),
    headers:headers({'content-type':'application/json; charset=utf-8'})})});await f.connect();
  const r=await sendChat(f);assert.match(r.message,/conflict/i);assert.match(r.message,/do not automatically retry/i);assert.equal(posts(f).length,1);
  assert.ok(f.errors.includes('Claude /api/organizations/:id/chat_conversations/:id/completion HTTP 409: cf=none application/json conflict_error/pending_tool: Busy on :id and :id FORGED: line'),f.errors.join('\n'));
  assert.match(r.message,/pending_tool/);
  assert.match(r.message,/new chat/i);
  const report=(await f.config({type:'status'})).lastConflict;
  assert.match(report,/HTTP 409 · follow-up · conflict_error\/pending_tool · .*Z$/);
  assert.doesNotMatch(r.message+report,/Busy|FORGED|toolu_|secret-cookie/);
  // Unreadable body still logs cleanly without altering the conflict error.
  const g=fixture({['POST '+POST]:()=>({status:409,headers:{},json:async()=>{throw new Error('bad');}})});await g.connect();
  assert.match((await sendChat(g)).message,/conflict/i);
  assert.ok(g.errors.includes('Claude /api/organizations/:id/chat_conversations/:id/completion HTTP 409: cf=none no-content-type unknown'),g.errors.join('\n'));
});

test('generic send forwards status unchanged to saved default without listing or reading history',async()=>{
  const f=fixture();await f.connect();await useDefault(f);await f.config({type:'select',session_id:'code:'+CODE});f.calls.length=0;
  const r=await f.action('send_to_agent',{message:'status'});
  assert.equal(r.session_id,'code:'+CODE);
  assert.deepEqual(f.calls.map(c=>c.key),['GET '+CDETAIL,'POST '+CPOST]);
  assert.equal(JSON.parse(posts(f)[0].init.body).events[0].payload.message.content[0].text,'status ⌚');
});
test('unknown actions are rejected before touching the network',async()=>{
  const f=fixture();await f.connect();f.calls.length=0;
  for(const name of ['send_to_claude','list_claude_chats','read_claude_session']){
    assert.equal((await f.action(name,{message:'hello'})).code,'INVALID_ARGS');
  }
  assert.equal(f.calls.length,0);
});
test('chats source lists both kinds with the nickname as name and the chat id as instanceId',async()=>{
  const f=fixture();await f.connect();await f.config({type:'save_session',session_id:'code:'+CODE,nickname:'work'});
  const r=await f.source('chats');
  assert.deepEqual(Array.from(r.instances,i=>i.instanceId),['chat:'+CHAT,'code:'+CODE]);
  assert.deepEqual(Array.from(r.instances,i=>i.properties.name.shortText.text),['Planning','work']);
  assert.deepEqual(Array.from(r.instances,i=>i.properties.title.shortText.text),['Planning','CoreApp']);
  assert.equal(r.instances[1].properties.url.longText.text,'https://claude.ai/code/'+CODE);
  assert.equal((await f.action('send_to_agent',{chat_id:r.instances[1].instanceId,message:'status'})).session_id,'code:'+CODE);
});
test('chats source needs sign-in and an organization; configured depends on the mode',async()=>{
  const f=fixture();assert.equal((await f.source('chats')).code,'AUTH_REQUIRED');
  assert.equal((await f.source()).instances[0].properties.configured.boolean.value,false);
  await f.connect();
  let c=(await f.source()).instances[0].properties;assert.equal(c.configured.boolean.value,true);assert.equal(c.name.shortText.text,'New chat');
  await useDefault(f);assert.equal((await f.source()).instances[0].properties.configured.boolean.value,false);
  await f.config({type:'select',session_id:'code:'+CODE});
  c=(await f.source()).instances[0].properties;assert.equal(c.configured.boolean.value,true);assert.equal(c.name.shortText.text,'CoreApp');
  assert.equal((await f.source('other')).code,'INVALID_ARGS');
});
test('new-chat mode needs an organization before it reads as configured',async()=>{
  const f=fixture({'GET /api/organizations':()=>json([{uuid:ORG,name:'A'},{uuid:OTHER,name:'B'}])});await f.connect();
  assert.equal((await f.source()).instances[0].properties.configured.boolean.value,false);
  await f.config({type:'organization',id:ORG});
  assert.equal((await f.source()).instances[0].properties.configured.boolean.value,true);
});
test('with no chat named a message starts a new conversation under the root message',async()=>{
  const f=fixture();await f.connect();newChatRoutes(f);f.calls.length=0;
  const r=await f.action('send_to_agent',{message:'hello 世界'});
  assert.equal(r.ok,true);assert.match(r.text,/new chat/);
  const create=f.calls.find(c=>c.key===CREATE),created=JSON.parse(create.init.body);
  assert.equal(created.name,'');assert.equal(created.include_conversation_preferences,true);
  assert.equal(r.session_id,'chat:'+created.uuid);assert.equal(r.url,'https://claude.ai/chat/'+created.uuid);
  const completion=JSON.parse(posts(f)[1].init.body);
  assert.equal(posts(f)[1].key,'POST '+BASE+'/chat_conversations/'+created.uuid+'/completion');
  assert.equal(completion.parent_message_uuid,ROOT);assert.equal(completion.prompt,'hello 世界 ⌚');
  assert.equal(completion.timezone,Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC');
  assert.equal(completion.tools,undefined);
  // Besides the two POSTs and tool discovery, only the new chat itself may be read (for the saved turn).
  const allowedGet=k=>k.startsWith('GET '+BASE+'/chat_conversations/'+created.uuid+'?')||k==='GET '+MCP_SERVERS||k==='GET /api/account';
  assert.deepEqual(f.calls.filter(c=>!allowedGet(c.key)).map(c=>c.key.split(' ')[0]),['POST','POST']);
});
test('a null chat_id means no chat was named',async()=>{
  const f=fixture();await f.connect();newChatRoutes(f);
  const r=await f.action('send_to_agent',{chat_id:null,message:'hello'});
  assert.equal(r.ok,true);assert.ok(f.calls.some(c=>c.key===CREATE));
  await useDefault(f);await f.config({type:'select',session_id:'code:'+CODE});
  assert.equal((await f.action('send_to_agent',{chat_id:null,message:'status'})).session_id,'code:'+CODE);
});
test('a chat the server did not create sends nothing and is not reported as uncertain',async()=>{
  for(const handler of [()=>json({uuid:OTHER}),()=>json({},500),()=>{throw new Error('down');}]){
    const f=fixture();await f.connect();f.routes[CREATE]=handler;
    const r=await f.action('send_to_agent',{message:'hello'});
    assert.equal(r.code,'PLUGIN_UNAVAILABLE');assert.doesNotMatch(r.message,/uncertain/);assert.equal(posts(f).length,1);
  }
});
test('a named chat still goes to that chat in new-chat mode, and the mode persists',async()=>{
  const f=fixture();await f.connect();await f.config({type:'save_session',session_id:'code:'+CODE,nickname:'work'});
  assert.equal((await f.action('send_to_agent',{chat_id:'work',message:'status'})).session_id,'code:'+CODE);
  assert.equal((await f.config({type:'status'})).mode,'new_chat');
  assert.ok((await f.config({type:'mode',mode:'sideways'})).error);
  assert.equal((await useDefault(f)).mode,'default_chat');
  assert.equal(JSON.parse(f.storage.get('claude.connection.v1')).mode,'default_chat');
  assert.equal((await f.action('send_to_agent',{message:'status'})).code,'INVALID_ARGS');
});

const configured=async f=>(await f.source()).instances[0].properties;
const legacy=(f,extra)=>f.storage.set('claude.connection.v1',JSON.stringify({cookie:'secret-cookie',organizations:[{id:ORG,name:'Personal'}],org:ORG,...extra}));
test('Claude Code never starts a new session: with no default it fails without sending',async()=>{
  const f=fixture();await f.connect();newChatRoutes(f);
  const s=await f.config({type:'kind',kind:'code'});assert.equal(s.kind,'code');assert.equal(s.mode,'default_chat');
  assert.equal((await f.config({type:'mode',mode:'new_chat'})).mode,'default_chat');
  assert.match((await f.action('send_to_agent',{message:'hello'})).message,/Claude Code session/);assert.equal(f.calls.filter(c=>c.key.startsWith('POST')).length,0);
  const c=await configured(f);assert.equal(c.configured.boolean.value,false);assert.match(c.configured.shortText.text,/Claude Code session/);
  assert.ok((await f.config({type:'kind',kind:'cursor'})).error);
});
test('each kind only uses a default of its own kind',async()=>{
  const f=fixture();await f.connect();await useDefault(f);await f.config({type:'select',session_id:'chat:'+CHAT});
  assert.equal((await f.config({type:'kind',kind:'code'})).selected,null);
  assert.equal((await configured(f)).configured.boolean.value,false);
  assert.equal((await f.action('send_to_agent',{message:'hello'})).code,'INVALID_ARGS');assert.equal(posts(f).length,0);
  assert.equal((await f.config({type:'list',kind:'chat'})).sessions[0].isDefault,false);
  const s=await f.config({type:'select',session_id:'code:'+CODE});assert.equal(s.kind,'code');assert.equal(s.selected.session_id,'code:'+CODE);
  let c=await configured(f);assert.equal(c.configured.boolean.value,true);assert.equal(c.name.shortText.text,'CoreApp');
  assert.equal((await f.action('send_to_agent',{message:'status'})).session_id,'code:'+CODE);
  // Back to Claude in new-chat mode: no default needed, and a named Code chat still routes there.
  await f.config({type:'kind',kind:'claude'});await f.config({type:'mode',mode:'new_chat'});
  c=await configured(f);assert.equal(c.configured.boolean.value,true);assert.equal(c.name.shortText.text,'New chat');
  assert.equal((await f.action('send_to_agent',{chat_id:'code:'+CODE,message:'status'})).session_id,'code:'+CODE);
  await f.config({type:'mode',mode:'default_chat'});assert.equal((await configured(f)).configured.boolean.value,false);
});
test('state saved before kinds existed infers the kind and keeps the mode',async()=>{
  let f=fixture();legacy(f,{mode:'default_chat',selected:{session_id:'code:'+CODE,title:'CoreApp'}});
  let s=await f.config({type:'status'});assert.equal(s.kind,'code');assert.equal(s.selected.session_id,'code:'+CODE);
  assert.equal((await f.action('send_to_agent',{message:'status'})).session_id,'code:'+CODE);
  f=fixture();legacy(f,{mode:'default_chat',selected:{session_id:'chat:'+CHAT,title:'Planning'}});
  s=await f.config({type:'status'});assert.equal(s.kind,'claude');assert.equal(s.mode,'default_chat');assert.equal((await configured(f)).name.shortText.text,'Planning');
  // New-chat mode with a Code default kept starting new Claude chats, and still does.
  f=fixture();legacy(f,{selected:{session_id:'code:'+CODE,title:'CoreApp'}});newChatRoutes(f);
  s=await f.config({type:'status'});assert.equal(s.kind,'claude');assert.equal(s.mode,'new_chat');
  assert.match((await f.action('send_to_agent',{message:'hello'})).text,/new chat/);
});
test('chat_id "new" always starts a new Claude chat, whatever the kind and mode',async()=>{
  const f=fixture();await f.connect();newChatRoutes(f);
  await f.config({type:'select',session_id:'code:'+CODE});await useDefault(f);
  for(const chat_id of ['new','New Chat','  NEW ']){
    f.calls.length=0;const r=await f.action('send_to_agent',{chat_id,message:'hello'});
    assert.match(r.text,/new chat/);assert.ok(r.session_id.startsWith('chat:'));
    assert.deepEqual(JSON.parse(r.semanticResult),{type:'MESSAGE_SENT',recipientName:'Claude',text:'hello ⌚',contactId:r.session_id});assert.ok(f.calls.some(c=>c.key===CREATE));
    assert.ok(!f.calls.some(c=>c.key.startsWith('GET')&&!c.key.startsWith('GET '+BASE+'/chat_conversations/'+r.session_id.slice(5)+'?')&&c.key!=='GET '+MCP_SERVERS&&c.key!=='GET /api/account'));
  }
  await f.config({type:'kind',kind:'claude'});
  assert.match((await f.action('send_to_agent',{chat_id:'new',message:'hello'})).text,/new chat/);
  assert.equal((await f.action('send_to_agent',{chat_id:'newsletter',message:'hello'})).code,'INVALID_ARGS');
});
test('"new" and "new chat" are reserved and cannot be nicknames',async()=>{
  const f=fixture();await f.connect();
  for(const nickname of ['new','New Chat']) assert.match((await f.config({type:'save_session',session_id:'chat:'+CHAT,nickname})).error,/reserved/);
  assert.equal((await f.config({type:'list',kind:'chat'})).sessions[0].nickname,'');
  assert.equal((await f.config({type:'save_session',session_id:'chat:'+CHAT,nickname:'newsletter'})).error,undefined);
});
test('choosing a default of a different kind than the page shows is rejected and changes nothing',async()=>{
  const f=fixture();await f.connect();await useDefault(f);f.calls.length=0;
  assert.match((await f.config({type:'select',session_id:'code:'+CODE,kind:'claude'})).error,/Claude chat/);
  assert.match((await f.config({type:'select',session_id:'chat:'+CHAT,kind:'code'})).error,/Claude Code session/);
  assert.equal(f.calls.length,0);
  const s=await f.config({type:'status'});assert.equal(s.kind,'claude');assert.equal(s.selected,null);
  assert.equal((await f.config({type:'select',session_id:'chat:'+CHAT,kind:'claude'})).selected.session_id,'chat:'+CHAT);
});
const memory=()=>{const m=new Map();return {getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k)};};
const permissions=states=>({query:async key=>states[key]??'granted'});
test('reach: with Pebble.permissions, a domain not granted is named for sure, without any request',async()=>{
  const s=fixture().sandbox,request=()=>{throw new Error('no request expected');};
  assert.equal(await s.blockedHost(request,permissions({})),null);
  assert.deepEqual({...await s.blockedHost(request,permissions({'Internet/claude.ai':'denied'}))},{host:'claude.ai',sure:true});
  assert.deepEqual({...await s.blockedHost(request,permissions({'Internet/claude.ai':'prompt'}))},{host:'claude.ai',sure:true});
  s.HOSTS.push('second.example');
  try { assert.equal((await s.blockedHost(request,permissions({'Internet/second.example':'denied'}))).host,'second.example'); }
  finally { s.HOSTS.pop(); }
  assert.equal(s.blockedMessage({host:'claude.ai',sure:true}),'Claude doesn\'t have permission to connect to claude.ai. Turn on "Connect to claude.ai" in Claude\'s Permissions.');
});
test('reach: without it, first failure wins as a guess, a stalled probe does not block, the last check is remembered',async()=>{
  const f=fixture(),s=f.sandbox;s.localStorage=memory();
  assert.equal(await s.blockedHost(async()=>({status:403}),null),null);
  assert.deepEqual({...await s.blockedHost(()=>Promise.reject(new TypeError('blocked')),null)},{host:'claude.ai',sure:false});
  s.HOSTS.push('stalled.example');s.PROBES['stalled.example']='https://stalled.example/';
  try { assert.equal((await s.blockedHost(url=>url.includes('stalled')?new Promise(()=>{}):Promise.reject(new TypeError('blocked')),null)).host,'claude.ai'); }
  finally { s.HOSTS.pop(); }
  await s.checkReach(s.localStorage,()=>Promise.reject(new TypeError('blocked')));assert.deepEqual({...s.lastBlocked(s.localStorage)},{host:'claude.ai',sure:false});
  await s.checkReach(s.localStorage,async()=>({status:200}));assert.equal(s.lastBlocked(s.localStorage),null);
  s.localStorage.setItem('claude.blocked.v1','claude.ai');assert.equal(s.lastBlocked(s.localStorage),null);
});
test('reach: an unreachable send names the blocked domain and keeps the uncertainty warning',async()=>{
  const f=fixture({['POST '+CPOST]:()=>{throw new TypeError('fetch failed');}});f.sandbox.localStorage=memory();f.sandbox.localStorage.setItem('claude.blocked.v1',JSON.stringify({host:'claude.ai',sure:false}));
  await f.connect();const r=await sendCode(f);
  assert.match(r.message,/^Claude doesn't have permission to connect to claude\.ai\. Turn on "Connect to claude\.ai" in Claude's Permissions, or check your internet connection\. Delivery is uncertain/);
  f.sandbox.fetch=async()=>({status:200});assert.equal((await f.config({type:'reach'})).blocked,null);assert.equal(f.sandbox.localStorage.getItem('claude.blocked.v1'),null);
});
test('reach: a send the host refuses as not allowed names the domain for sure, with no cached check',async()=>{
  const f=fixture({['POST '+CPOST]:()=>{throw Object.assign(new Error('fetch not allowed: https://claude.ai'+CPOST),{name:'NotAllowedError'});}});f.sandbox.localStorage=memory();
  await f.connect();f.sandbox.Pebble.permissions=permissions({'Internet/claude.ai':'denied'});const r=await sendCode(f);
  assert.match(r.message,/^Claude doesn't have permission to connect to claude\.ai\. Turn on "Connect to claude\.ai" in Claude's Permissions\. Delivery is uncertain/);
  const reply=await f.config({type:'reach'});assert.deepEqual({...reply.blocked},{host:'claude.ai',sure:true});
});

const DUET='/v1/code/aibo/project?omit_timeline=true', CHANNEL='chan_example123';
const duet=()=>({id:CHANNEL,template:'aibo',archived_at:null,disabled_at:null,disabled_by_plan:false});
function duetFixture(overrides={}) {
  return fixture({['GET '+DUET]:()=>json({channel:duet()}),
    ['POST /v1/code/channels/'+CHANNEL+'/messages']:()=>json({message_id:'cmsg_accepted123',deduplicated:false}),...overrides});
}
test('Duet stays off for existing installs, direct IDs and list requests until opted in',async()=>{
  const f=duetFixture();await f.connect();
  assert.equal((await f.config({type:'status'})).kind,'claude');
  await f.source('chats');assert.ok(!f.calls.some(c=>c.key.includes('/aibo/')));
  assert.equal((await f.action('send_to_agent',{message:'hello',chat_id:'duet:main'})).code,'INVALID_ARGS');
  assert.ok((await f.config({type:'list',kind:'duet'})).error);
  assert.equal(posts(f).length,0);
});
test('Duet opt-in discovers existing main chat with client-app header and returns acknowledgment',async()=>{
  const f=duetFixture();await f.connect();
  const state=await f.config({type:'kind',kind:'duet'});
  assert.equal(state.kind,'duet');assert.equal(state.selected.session_id,'duet:main');
  assert.equal(state.mode,'default_chat');
  assert.equal(f.calls.at(-1).init.headers['anthropic-client-app'],'com.anthropic.aibo.web');
  assert.equal(posts(f).length,0);
  assert.equal((await f.source()).instances[0].properties.configured.boolean.value,true);
  const rows=(await f.source('chats')).instances;
  assert.ok(rows.some(r=>r.instanceId==='duet:main'&&r.properties.url.longText.text==='https://claude.ai/duet'));
  const result=await f.action('send_to_agent',{message:'hello'});
  assert.equal(result.ok,true);assert.equal(result.message_id,'cmsg_accepted123');assert.equal(result.url,'https://claude.ai/duet');
  const post=posts(f)[0],body=JSON.parse(post.init.body);
  assert.deepEqual(Object.keys(body).sort(),['body','client_message_id']);
  assert.equal(body.body,'hello ⌚');assert.match(body.client_message_id,/^[0-9a-f-]{36}$/);
  assert.equal(post.init.headers['anthropic-client-app'],'com.anthropic.aibo.web');
  assert.equal(posts(f).length,1);
});
test('Duet aliases route to main; switching away disables Duet and preserves regular default',async()=>{
  const f=duetFixture();await f.connect();await useDefault(f);await f.config({type:'select',session_id:'chat:'+CHAT});
  await f.config({type:'kind',kind:'duet'});
  for(const id of ['duet','Claude Duet','duet:main']) assert.equal((await f.action('send_to_agent',{message:'test',chat_id:id})).ok,true);
  await f.config({type:'kind',kind:'claude'});
  assert.equal((await f.config({type:'status'})).selected.session_id,'chat:'+CHAT);
  const count=posts(f).length;
  assert.equal((await f.action('send_to_agent',{message:'test',chat_id:'duet:main'})).code,'INVALID_ARGS');
  assert.equal(posts(f).length,count);
});
test('MOB-18952: a protected Duet rejection leaves existing chat sends and conflicts independent',async()=>{
  const duetPost='POST /v1/code/channels/'+CHANNEL+'/messages';
  const f=duetFixture({[duetPost]:()=>json({error:{type:'permission_error',code:'untrusted_device'}},403)});
  const send=()=>f.action('send_to_agent',{message:'test'});
  await f.connect();
  await useDefault(f);
  await f.config({type:'select',session_id:'chat:'+CHAT});
  assert.equal((await send()).ok,true);

  await f.config({type:'kind',kind:'duet'});
  f.routes['GET '+DUET]=()=>json({channel:{...duet(),device_protected:true}});
  assert.equal((await f.config({type:'duet_available'})).deviceProtected,true);
  assert.equal((await send()).code,'PERMISSION_DENIED');
  assert.equal((await f.config({type:'status'})).duetBlocked,true);

  await f.config({type:'kind',kind:'claude'});
  assert.equal((await send()).ok,true);
  // The mock keeps the chat leaf fixed. Only the new turn IDs should differ.
  const chatBodies=posts(f).filter(c=>c.key==='POST '+POST).map(c=>{
    const {turn_message_uuids,...body}=JSON.parse(c.init.body);
    return body;
  });
  assert.deepEqual(chatBodies[1],chatBodies[0]);

  f.routes['POST '+POST]=()=>json({},409);
  const conflict=await send();
  assert.equal(conflict.code,'PLUGIN_UNAVAILABLE');
  assert.match(conflict.message,/HTTP 409/);
  assert.deepEqual(posts(f).map(c=>c.key),['POST '+POST,duetPost,'POST '+POST,'POST '+POST]);
});
test('Duet availability is checked before opt-in and every send without creating a project',async()=>{
  for(const channel of [null,{...duet(),id:'../bad'},{...duet(),template:'other'},{...duet(),archived_at:'now'},{...duet(),disabled_at:'now'},{...duet(),disabled_by_plan:true}]) {
    const f=duetFixture();await f.connect();
    f.routes['GET '+DUET]=()=>json({channel});
    assert.ok((await f.config({type:'kind',kind:'duet'})).error);
    assert.equal((await f.config({type:'status'})).kind,'claude');
    f.routes['GET '+DUET]=()=>json({channel:duet()});await f.config({type:'kind',kind:'duet'});
    f.routes['GET '+DUET]=()=>json({channel});
    assert.ok(!(await f.action('send_to_agent',{message:'test'})).ok);assert.equal(posts(f).length,0);
  }
});
test('Duet malformed acknowledgments and failed sends are uncertain and never retried',async()=>{
  for(const response of [()=>json({}),()=>json({message_id:''}),()=>json({message_id:'bad/id'}),()=>json({},500),()=>{throw new Error('offline');}]) {
    const f=duetFixture({['POST /v1/code/channels/'+CHANNEL+'/messages']:response});await f.connect();await f.config({type:'kind',kind:'duet'});
    assert.match((await f.action('send_to_agent',{message:'test'})).message,/uncertain/i);
    assert.equal(posts(f).length,1);
  }
});
test('changing organization clears Duet opt-in; explicit new still creates a regular chat',async()=>{
  const f=duetFixture();await f.connect();await f.config({type:'kind',kind:'duet'});newChatRoutes(f);
  assert.equal((await f.action('send_to_agent',{message:'test',chat_id:'new'})).ok,true);
  assert.ok(!posts(f).some(c=>c.key.includes('/channels/')));
  await f.config({type:'organization',id:ORG});
  assert.equal((await f.config({type:'status'})).kind,'claude');
});
test('existing exact nicknames take precedence over Duet name aliases',async()=>{
  const f=duetFixture();await f.connect();
  await f.config({type:'save_session',session_id:'chat:'+CHAT,nickname:'Duet'});
  await f.config({type:'kind',kind:'duet'});
  assert.equal((await f.action('send_to_agent',{message:'test',chat_id:'Duet'})).session_id,'chat:'+CHAT);
});
test('Duet detection leaves new setups on New Claude chat and reports deviceProtected',async()=>{
  const f=duetFixture();
  assert.equal((await f.config({type:'duet_available'})).available,false);assert.equal(f.calls.length,0);
  await f.connect();
  const before=JSON.stringify([...f.storage]);
  const first=await f.config({type:'duet_available'});
  assert.equal(first.available,true);assert.equal(first.deviceProtected,null);assert.equal(first.status,undefined);
  assert.equal((await f.config({type:'status'})).kind,'claude');
  assert.equal((await f.config({type:'status'})).mode,'new_chat');
  assert.equal(JSON.stringify([...f.storage]),before);assert.equal(posts(f).length,0);
  f.routes['GET '+DUET]=()=>json({channel:{...duet(),device_protected:true}});
  const prot=await f.config({type:'duet_available'});
  assert.equal(prot.available,true);assert.equal(prot.deviceProtected,true);
  f.routes['GET '+DUET]=()=>json({channel:{...duet(),device_protected:false}});
  assert.equal((await f.config({type:'duet_available'})).deviceProtected,false);
  f.routes['GET '+DUET]=()=>json({channel:{...duet(),device_protected:true}});
  // An existing Duet selection stays intact.
  await f.config({type:'kind',kind:'duet'});
  assert.equal((await f.config({type:'duet_available'})).deviceProtected,true);
  assert.equal((await f.config({type:'status'})).kind,'duet');
});
test('Duet detection hides missing, disabled, and unverified conversations without breaking sign-in',async()=>{
  for(const response of [()=>json({}),()=>json({channel:{...duet(),disabled_by_plan:true}}),()=>json({},403),()=>json({},500),()=>{throw new Error('offline');}]) {
    const f=duetFixture({['GET '+DUET]:response});await f.connect();
    assert.equal((await f.config({type:'duet_available'})).available,false);
    assert.equal((await f.config({type:'status'})).configured,true);
    assert.equal(posts(f).length,0);
  }
});
test('Duet detection waits for an organization and uses the newly selected organization',async()=>{
  const f=duetFixture({'GET /api/organizations':()=>json([{uuid:ORG,name:'A'},{uuid:OTHER,name:'B'}])});await f.connect();
  assert.equal((await f.config({type:'duet_available'})).available,false);
  assert.ok(!f.calls.some(c=>c.key.includes('/aibo/')));
  await f.config({type:'organization',id:OTHER});
  assert.equal((await f.config({type:'duet_available'})).available,true);
  assert.equal(f.calls.at(-1).init.headers['x-organization-uuid'],OTHER);
});

test('unavailable Duet does not block regular chat discovery or title sends',async()=>{
  for(const response of [()=>json({}),()=>json({channel:{...duet(),disabled_by_plan:true}}),()=>json({},403),()=>json({},404),()=>json({},500),()=>{throw new Error('offline');}]) {
    const f=duetFixture();await f.connect();await f.config({type:'kind',kind:'duet'});
    f.routes['GET '+DUET]=response;
    const rows=(await f.source('chats')).instances;
    assert.deepEqual(Array.from(rows,r=>r.instanceId).sort(),['chat:'+CHAT,'code:'+CODE].sort());
    for(const [title,id] of [['Planning','chat:'+CHAT],['CoreApp','code:'+CODE]]) {
      const result=await f.action('send_to_agent',{message:'test',chat_id:title});
      assert.equal(result.ok,true);assert.equal(result.session_id,id);
    }
    assert.ok(!(await f.action('send_to_agent',{message:'test',chat_id:'duet:main'})).ok);
    assert.equal(posts(f).length,2);
    assert.ok(!posts(f).some(c=>c.key.includes('/channels/')));
  }
});
test('"start a new task" creates a Code session on the saved environment, then sends the prompt',async()=>{
  const ENVS='GET /v1/environment_providers/private/organizations/'+ORG+'/environments?limit=1000',ENV='env_01devMac';
  const f=fixture({[ENVS]:()=>json({environments:[
    {environment_id:ENV,kind:'bridge',state:'active',name:'Mac-Studio:dev:cb30',bridge_info:{machine_name:'Mac-Studio',directory:'/Users/x/dev',online:true}},
    {environment_id:'env_old',kind:'anthropic_cloud',state:'archived',name:'Old'}]}),
    'POST /v1/code/sessions':()=>json({deduplicated:false,session:{id:'cse_new1',environment_kind:'bridge'}}),
    'POST /v1/code/sessions/cse_new1/events':()=>json({results:[{event_id:'evt-9'}]})});
  await f.connect();
  // Without an environment, a spoken "new task" falls back to a regular new chat; explicit chat_id fails without sending.
  assert.equal((await f.action('send_to_agent',{chat_id:'new task',message:'x'})).code,'INVALID_ARGS');assert.equal(posts(f).length,0);
  assert.deepEqual(JSON.parse(JSON.stringify((await f.config({type:'environments'})).environments)),[{id:ENV,kind:'bridge',name:'dev · Mac-Studio',online:true}]);
  assert.ok((await f.config({type:'environment',id:'env_old'})).error);
  assert.deepEqual(JSON.parse(JSON.stringify((await f.config({type:'environment',id:ENV})).environment)),{id:ENV,name:'dev · Mac-Studio'});
  for(const [message,prompt] of [['Start a new task find out why pebble cluster is down','find out why pebble cluster is down'],
    ['please start new code session: run tests','run tests']]){
    f.calls.length=0;const r=await f.action('send_to_agent',{message});assert.equal(r.ok,true,r.message);
    const [create,event]=posts(f);assert.deepEqual(JSON.parse(create.init.body),{environment_id:ENV,config:{sources:[],outcomes:[]},events:[]});
    assert.equal(create.init.headers['x-organization-uuid'],ORG);
    assert.equal(JSON.parse(event.init.body).events[0].payload.message.content[0].text,prompt+' ⌚');assert.equal(r.session_id,'code:cse_new1');
  }
  // "new chat" always stays a regular Claude chat, even with Claude Code chosen.
  newChatRoutes(f);await f.config({type:'kind',kind:'code'});f.calls.length=0;
  assert.match((await f.action('send_to_agent',{message:'start a new chat hi'})).session_id,/^chat:/);
  assert.equal((await f.action('send_to_agent',{message:'restart a new chat hi',chat_id:'code:'+CODE})).ok,true);
  assert.equal((await f.config({type:'save_session',session_id:'code:'+CODE,nickname:'New Task'})).error.includes('reserved'),true);
  await f.config({type:'organization',id:ORG});assert.equal((await f.config({type:'status'})).environment,null);
});
test('new task: failed create says nothing was sent; failed first message never invites a retry; old "new task" nickname still wins',async()=>{
  const ENVS='GET /v1/environment_providers/private/organizations/'+ORG+'/environments?limit=1000',ENV='env_01devMac';
  const f=fixture({[ENVS]:()=>json({environments:[{environment_id:ENV,kind:'bridge',state:'active',bridge_info:{machine_name:'Mac-Studio',directory:'/x/dev'}}]}),
    'POST /v1/code/sessions':()=>json({},500),'POST /v1/code/sessions/cse_new1/events':()=>json({},429)});
  await f.connect();await f.config({type:'environment',id:ENV});
  let r=await f.action('send_to_agent',{chat_id:'new task',message:'hi'});assert.match(r.message,/Nothing was sent/);assert.equal(posts(f).length,1);
  f.routes['POST /v1/code/sessions']=()=>json({session:{id:'cse_new1'}});f.calls.length=0;
  r=await f.action('send_to_agent',{chat_id:'new task',message:'hi'});assert.equal(r.code,'PLUGIN_UNAVAILABLE');
  assert.match(r.message,/may not have arrived.*do not automatically retry/);assert.equal(posts(f).length,2);
  const saved=JSON.parse(f.storage.get('claude.connection.v1'));saved.nicknamesByOrg={[ORG]:{['code:'+CODE]:'New Task'}};f.storage.set('claude.connection.v1',JSON.stringify(saved));
  f.calls.length=0;assert.equal((await f.action('send_to_agent',{chat_id:'new task',message:'hi'})).session_id,'code:'+CODE);
});
test('"tell the <name> session to <prompt>" with no chat_id routes by name, not to the default',async()=>{
  const f=duetFixture();await f.connect();await useDefault(f);await f.config({type:'select',session_id:'chat:'+CHAT});await f.config({type:'kind',kind:'duet'});
  f.routes['GET /v1/code/sessions?limit=100']=()=>json({data:[{id:CODE,title:'Claude chat app fixes'}],next_cursor:null});
  f.routes['GET '+CDETAIL]=()=>json({id:CODE,title:'Claude chat app fixes',status:'active'});
  const sent=()=>{const p=posts(f)[0],b=JSON.parse(p.init.body);return p.key.endsWith('/events')?b.events[0].payload.message.content[0].text:b.body||b.prompt;};
  for(const [message,prompt] of [['Tell Claude chat app session to run pwd','run pwd'],['ask the chat app session: run pwd','run pwd'],
    ['tell the chat app session to ./run.sh -1','./run.sh -1']]){
    f.calls.length=0;const r=await f.action('send_to_agent',{message});assert.equal(r.session_id,'code:'+CODE,r.message);assert.equal(sent(),prompt+' ⌚');
  }
  // Not a named destination: the whole message goes to the default (Duet here), untouched.
  for(const message of ['ask about the login session bug','tell the team chat we are late','tell Claude session to run pwd',
    'tell Claude Code session to run pwd','tell the new chat to run pwd','tell the session to run pwd','tell '+' '.repeat(16000-6)+'x']){
    f.calls.length=0;const r=await f.action('send_to_agent',{message});assert.equal(r.session_id,'duet:main',message);assert.equal(sent(),message+' ⌚');
  }
  // A named session that matches nothing fails without sending.
  f.calls.length=0;assert.equal((await f.action('send_to_agent',{message:'tell the nowhere session to run pwd'})).code,'INVALID_ARGS');assert.equal(posts(f).length,0);
  // An explicit chat_id wins; the message is sent untouched.
  f.calls.length=0;const r=await f.action('send_to_agent',{chat_id:'code:'+CODE,message:'tell the chat app session to run pwd'});
  assert.equal(r.session_id,'code:'+CODE);assert.equal(sent(),'tell the chat app session to run pwd ⌚');
});
test('a spoken chat_id like "Claude chat app session" falls back to "chat app" only when the full name matches nothing',async()=>{
  const f=fixture();await f.connect();
  const codes=[[CODE,'chat app'],['cse_other','Claude plugin chat test'],['cse_plug','plugin notes']];
  f.routes['GET /v1/code/sessions?limit=100']=()=>json({data:codes.map(([id,title])=>({id,title})),next_cursor:null});
  for(const [id,title] of codes){f.routes['GET /v1/code/sessions/'+id]=()=>json({id,title,status:'active'});f.routes['POST /v1/code/sessions/'+id+'/events']=()=>json({results:[{event_id:'evt-'+id}]});}
  const to=async chat_id=>{const r=await f.action('send_to_agent',{chat_id,message:'run pwd'});return r.session_id||r.message;};
  for(const chat_id of ['Claude chat app','claude code chat app session','chat app session']) assert.equal(await to(chat_id),'code:'+CODE,chat_id);
  // The full name wins when it matches: "Claude plugin" stays on its one title, not every "plugin".
  assert.equal(await to('Claude plugin'),'code:cse_other');
  // Bare "plugin" matches two titles: the one with the latest message wins.
  f.routes['GET /v1/code/sessions?limit=100']=()=>json({data:codes.map(([id,title])=>({id,title,last_event_at:id==='cse_plug'?'2026-11-28T12:00:00Z':'2026-11-28T11:00:00Z'})),next_cursor:null});
  assert.equal(await to('Claude plugin session'),'code:cse_plug');
  // Full-name title beats a bare nickname; full-name nickname beats everything; bare nicknames come before bare titles.
  await f.config({type:'save_session',session_id:'code:cse_plug',nickname:'chat app'});
  assert.equal(await to('Claude chat app'),'code:cse_plug','bare exact nickname beats bare title');
  f.routes['GET /v1/code/sessions?limit=100']=()=>json({data:[...codes,['cse_full','Claude chat app']].map(([id,title])=>({id,title})),next_cursor:null});
  f.routes['GET /v1/code/sessions/cse_full']=()=>json({id:'cse_full',title:'Claude chat app',status:'active'});f.routes['POST /v1/code/sessions/cse_full/events']=()=>json({results:[{event_id:'e'}]});
  assert.equal(await to('Claude chat app'),'code:cse_full');
  await f.config({type:'save_session',session_id:'code:cse_other',nickname:'Claude chat app production'});
  assert.equal(await to('Claude chat app'),'code:cse_other');
  // The no-match error names what was searched, capped and without control characters.
  assert.equal(await to('nothing\nFORGED: x'+'y'.repeat(80)),'No Claude chat matches "nothing FORGED: x'+'y'.repeat(43)+'". Choose one from agent/chats or in settings.');
});
test('agent/chats leaves out archived chats and Code sessions',async()=>{
  const f=fixture({['GET '+BASE+'/chat_conversations?limit=100']:()=>json([chat(),{...chat(),uuid:OTHER,name:'Old',is_archived:true}]),
    'GET /v1/code/sessions?limit=100':()=>json({data:[{id:CODE,title:'CoreApp'},{id:'cse_arch',title:'Done',status:'archived'}],next_cursor:null})});
  await f.connect();
  assert.deepEqual([...(await f.source('chats')).instances.map(i=>i.instanceId)].sort(),['chat:'+CHAT,'code:'+CODE].sort());
});

const SRV_LINEAR='66666666-6666-4666-8666-666666666666', SRV_CAL='77777777-7777-4777-8777-777777777777';
const SRV_SKIP='88888888-8888-4888-8888-888888888888', SRV_BAD='99999999-9999-4999-8999-999999999999';
const mcpTool=(name,extra={})=>({name,description:'Run '+name,inputSchema:{type:'object',properties:{q:{type:'string'}}},
  enabled_key:SRV_LINEAR+':'+name,always_approved_key:SRV_LINEAR+':'+name+'-0123456789abcdef0123456789abcdef',...extra});

test('chat sends attach connected MCP connector tools and web search with backend_execution',async()=>{
  const f=fixture({
    ['GET '+MCP_SERVERS]:()=>json([
      {uuid:SRV_LINEAR,name:'Linear',url:'https://mcp.linear.app/mcp',connection_state:'connected'},
      {uuid:SRV_CAL,name:'Calendar',url:'https://cal.example/mcp',connection_state:null,connection:{eligible:true}},
      {uuid:SRV_SKIP,name:'Disconnected',url:'https://off.example/mcp',connection_state:'disconnected',connection:{eligible:true}},
      {uuid:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',name:'Errored',url:'https://err.example/mcp',connection_state:'error'},
      {uuid:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',name:'Initiated',url:'https://init.example/mcp',connection_state:'initiated'},
      {uuid:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',name:'TurnedOff',url:'https://muted.example/mcp',connection_state:'connected',member_turned_off:true},
      {uuid:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',name:'PolicyBlocked',url:'https://pol.example/mcp',connection_state:'connected',org_policy_blocked:true},
      {uuid:'not-a-uuid',name:'BadId',url:'https://bad.example/mcp',connection_state:'connected'},
    ]),
    ['GET '+BASE+'/mcp/remote_servers/'+SRV_LINEAR+'/tools']:()=>json({tools:[
      mcpTool('list_issues',{annotations:{readOnlyHint:true},_meta:{ui:{resourceUri:'ui://linear/list'}}}),
      mcpTool('create_issue',{default_user_permission:'ask',_meta:{'ui/resourceUri':'ui://linear/new'}}),
    ]}),
    ['GET '+BASE+'/mcp/remote_servers/'+SRV_CAL+'/tools']:()=>json({tools:[
      mcpTool('list_events',{enabled_key:SRV_CAL+':list_events',always_approved_key:SRV_CAL+':list_events-0123456789abcdef0123456789abcdef',default_user_permission:'allow'}),
    ]}),
    'GET /api/account':()=>json({settings:{enabled_web_search:true,enabled_mcp_tools:{}}}),
  });
  await f.connect();newChatRoutes(f);f.calls.length=0;
  const r=await f.action('send_to_agent',{message:'check Linear'});assert.equal(r.ok,true);
  const completion=JSON.parse(posts(f)[1].init.body);
  assert.deepEqual(completion.tools,[
    {name:'list_issues',description:'Run list_issues',input_schema:{type:'object',properties:{q:{type:'string'}}},
      integration_name:'Linear',mcp_server_uuid:SRV_LINEAR,mcp_server_url:'https://mcp.linear.app/mcp',
      needs_approval:false,backend_execution:true,is_mcp_app:true,read_only_hint:true},
    {name:'create_issue',description:'Run create_issue',input_schema:{type:'object',properties:{q:{type:'string'}}},
      integration_name:'Linear',mcp_server_uuid:SRV_LINEAR,mcp_server_url:'https://mcp.linear.app/mcp',
      needs_approval:true,backend_execution:true,is_mcp_app:true},
    {name:'list_events',description:'Run list_events',input_schema:{type:'object',properties:{q:{type:'string'}}},
      integration_name:'Calendar',mcp_server_uuid:SRV_CAL,mcp_server_url:'https://cal.example/mcp',
      needs_approval:false,backend_execution:true,is_mcp_app:false},
    {type:'web_search_v0',name:'web_search'},
  ]);
  const toolGets=f.calls.filter(c=>c.key.includes('/mcp/remote_servers/')).map(c=>c.key);
  assert.deepEqual(toolGets,['GET '+BASE+'/mcp/remote_servers/'+SRV_LINEAR+'/tools','GET '+BASE+'/mcp/remote_servers/'+SRV_CAL+'/tools']);
});

test('connector tool filtering, approval rules, and chat vs account settings precedence',async()=>{
  const aKey=name=>SRV_LINEAR+':'+name+'-0123456789abcdef0123456789abcdef';
  const f=fixture({
    ['GET '+DETAIL]:()=>json({...chat(),settings:{enabled_web_search:false,enabled_mcp_tools:{
      [SRV_LINEAR+':chat_disabled']:false,
      [SRV_LINEAR+':explicitly_enabled']:true,
      [SRV_LINEAR+':always_allowed']:true,
      [SRV_LINEAR+':cap_ask']:true,
      [SRV_LINEAR+':rbac_ask']:true,
      [SRV_LINEAR+':explicit_deny_approval']:true,
    }}}),
    ['GET '+MCP_SERVERS]:()=>json([
      {uuid:SRV_LINEAR,name:'Linear',url:'https://mcp.linear.app/mcp',connection_state:'connected'},
      {uuid:SRV_CAL,name:'MutedOnPayload',url:'https://muted.example/mcp',connection_state:'connected'},
    ]),
    ['GET '+BASE+'/mcp/remote_servers/'+SRV_LINEAR+'/tools']:()=>json({tools:[
      mcpTool('chat_disabled'),
      mcpTool('account_disabled'),
      mcpTool('new_tool_blocked_by_newtools'),
      mcpTool('no_enabled_key',{enabled_key:undefined}),
      mcpTool('user_off',{enabled_key:SRV_LINEAR+':explicitly_enabled',user_disabled:true}),
      mcpTool('org_blocked',{enabled_key:SRV_LINEAR+':explicitly_enabled',org_max_permission:'blocked'}),
      mcpTool('app_only',{enabled_key:SRV_LINEAR+':explicitly_enabled',_meta:{ui:{visibility:['app']}}}),
      mcpTool('bad name!',{enabled_key:SRV_LINEAR+':explicitly_enabled'}),
      {description:'missing name',inputSchema:{type:'object'},enabled_key:SRV_LINEAR+':explicitly_enabled'},
      {name:null,description:'null name',inputSchema:{type:'object'},enabled_key:SRV_LINEAR+':explicitly_enabled'},
      {name:123,description:'number name',inputSchema:{type:'object'},enabled_key:SRV_LINEAR+':explicitly_enabled'},
      mcpTool('bad_schema',{enabled_key:SRV_LINEAR+':explicitly_enabled',inputSchema:{type:'array'}}),
      mcpTool('explicitly_enabled'),
      mcpTool('always_allowed',{default_user_permission:'ask'}),
      mcpTool('cap_ask',{effective_max_permission:'ask',default_user_permission:'allow'}),
      mcpTool('rbac_ask',{org_max_permission:'allow',rbac_max_permission:'ask',default_user_permission:'allow',annotations:{readOnlyHint:true}}),
      mcpTool('explicit_deny_approval',{default_user_permission:'allow',annotations:{readOnlyHint:true}}),
    ]}),
    ['GET '+BASE+'/mcp/remote_servers/'+SRV_CAL+'/tools']:()=>json({member_turned_off:true,tools:[mcpTool('hidden')]}),
    'GET /api/account':()=>json({settings:{enabled_web_search:true,enabled_mcp_tools:{
      [SRV_LINEAR+':account_disabled']:false,
      ['newtools='+SRV_LINEAR]:false,
      [aKey('always_allowed')]:true,
      [aKey('cap_ask')]:true,
      [aKey('rbac_ask')]:true,
      [aKey('explicit_deny_approval')]:false,
    }}}),
  });
  await f.connect();
  assert.equal((await sendChat(f)).ok,true);
  const completion=JSON.parse(posts(f)[0].init.body);
  assert.deepEqual(completion.tools.map(t=>[t.name,t.needs_approval]),[
    ['explicitly_enabled',true],
    ['always_allowed',false],
    ['cap_ask',true],
    ['rbac_ask',true],
    ['explicit_deny_approval',true],
  ]);
  // Empty chat enabled_mcp_tools ({}) still inherits account-level tool disables (and web search).
  f.routes['GET '+DETAIL]=()=>json({...chat(),settings:{enabled_mcp_tools:{}}});
  f.calls.length=0;
  assert.equal((await sendChat(f)).ok,true);
  assert.deepEqual(JSON.parse(posts(f)[0].init.body).tools,[{type:'web_search_v0',name:'web_search'}]);
});

test('new-chat tool discovery runs before createChat and polling respects the action clock budget',async()=>{
  const f=fixture({
    ['GET '+MCP_SERVERS]:()=>json([{uuid:SRV_LINEAR,name:'Linear',url:'https://mcp.linear.app/mcp',connection_state:'connected'}]),
    ['GET '+BASE+'/mcp/remote_servers/'+SRV_LINEAR+'/tools']:()=>json({tools:[mcpTool('list_issues',{annotations:{readOnlyHint:true}})]}),
  });
  await f.connect();newChatRoutes(f);f.calls.length=0;
  assert.equal((await f.action('send_to_agent',{message:'hi'})).ok,true);
  const keys=f.calls.map(c=>c.key);
  assert.ok(keys.indexOf('GET '+BASE+'/mcp/remote_servers/'+SRV_LINEAR+'/tools')<keys.indexOf(CREATE));
  // If discovery already burned the action budget, savedTurn polling does not spin for another 12 s.
  let t=1000,polls=0;
  const g=fixture({
    ['GET '+MCP_SERVERS]:()=>{t+=17500;return json([]);},
    ['GET '+DETAIL]:()=>{polls++;return json(chat());},
    ['POST '+POST]:async init=>{await Promise.resolve();return completionStream(init);},
  },()=>t);
  await g.connect();polls=0;
  assert.equal((await sendChat(g)).ok,true);
  assert.equal(polls,1); // only the initial detail() read, zero savedTurn polls after budget expired
});

test('failing MCP servers do not block chat sends and server UUIDs are redacted in error logs',async()=>{
  const f=fixture({
    ['GET '+MCP_SERVERS]:()=>json([
      {uuid:SRV_LINEAR,name:'Linear',url:'https://mcp.linear.app/mcp',connection_state:'connected'},
      {uuid:SRV_BAD,name:'Broken',url:'https://broken.example/mcp',connection_state:'connected'},
    ]),
    ['GET '+BASE+'/mcp/remote_servers/'+SRV_LINEAR+'/tools']:()=>json({tools:[mcpTool('list_issues',{annotations:{readOnlyHint:true}})]}),
    ['GET '+BASE+'/mcp/remote_servers/'+SRV_BAD+'/tools']:()=>json({error:'bad gateway'},502),
    'GET /api/account':()=>{throw new Error('account down');},
  });
  await f.connect();newChatRoutes(f);
  assert.equal((await f.action('send_to_agent',{message:'hi'})).ok,true);
  const completion=JSON.parse(posts(f)[1].init.body);
  assert.deepEqual(completion.tools.map(t=>t.name),['list_issues']);
  assert.ok(f.errors.some(e=>e.includes('/remote_servers/:id/tools: HTTP 502')));
  assert.ok(!f.errors.some(e=>e.includes(SRV_BAD)));
  // Total connector discovery failure still sends the message without a tools key, and timeZone falls back to UTC.
  const g=fixture({['GET '+MCP_SERVERS]:()=>json({},500)});
  g.sandbox.Intl={DateTimeFormat:()=>{throw new Error('no intl');}};
  await g.connect();newChatRoutes(g);
  assert.equal((await g.action('send_to_agent',{message:'hi'})).ok,true);
  const body=JSON.parse(posts(g)[1].init.body);
  assert.equal(body.tools,undefined);assert.equal(body.timezone,'UTC');
});

test('403 logs scrubbed details, flags trusted devices only on non-Cloudflare /v1/code/ POSTs, and tracks duetBlocked',async()=>{
  const headers=h=>({get:n=>h[n.toLowerCase()]??null});
  const DUET_POST='POST /v1/code/channels/'+CHANNEL+'/messages';
  // JSON 403 on Duet POST: trusted-devices copy, scrubbed log, duetBlocked set, cleared on org switch or success.
  const f=duetFixture({
    'GET /api/organizations':()=>json([{uuid:ORG,name:'A'},{uuid:OTHER,name:'B'}]),
    [DUET_POST]:()=>({...json({type:'error',secret:'secret-cookie',error:{type:'permission_error',details:{error_code:'untrusted_device'},message:'Blocked '+CHANNEL+'\r\nreq_xyz'}},403),
      headers:headers({'content-type':'application/json; charset=UTF-8'})}),
  });
  await f.connect();await f.config({type:'organization',id:ORG});await f.config({type:'kind',kind:'duet'});
  const r=await f.action('send_to_agent',{message:'test'});
  assert.equal(r.code,'PERMISSION_DENIED');assert.match(r.message,/trusted devices/);assert.equal(posts(f).length,1);
  assert.ok(f.errors.includes('Claude /v1/code/channels/:id/messages HTTP 403: cf=none application/json permission_error/untrusted_device: Blocked :id :id'),f.errors.join('\n'));
  assert.ok(!f.errors.some(e=>e.includes('secret-cookie')));
  assert.equal((await f.config({type:'status'})).duetBlocked,true);
  // Storage failure when clearing duetBlocked after a delivered send must not report an error.
  f.routes[DUET_POST]=()=>json({message_id:'cmsg_ok123'});
  const realSet=f.sandbox.Pebble.secureStorage.setItem;
  f.sandbox.Pebble.secureStorage.setItem=async()=>{throw new Error('disk full');};
  assert.equal((await f.action('send_to_agent',{message:'retry manually'})).ok,true);
  f.sandbox.Pebble.secureStorage.setItem=realSet;
  assert.equal((await f.action('send_to_agent',{message:'clear flag'})).ok,true);
  assert.equal((await f.config({type:'status'})).duetBlocked,false);
  // Org switch clears duetBlocked too.
  f.routes[DUET_POST]=()=>json({error:{type:'permission_error',message:'untrusted'}},403);
  await f.action('send_to_agent',{message:'blocked again'});
  assert.equal((await f.config({type:'status'})).duetBlocked,true);
  assert.equal((await f.config({type:'organization',id:OTHER})).duetBlocked,false);
  // Cloudflare HTML, text/plain, and unreadable 403s keep generic message and do not set duetBlocked.
  for (const [resp, expectedLog] of [
    [{status:403,headers:headers({'content-type':'text/html; charset=UTF-8','cf-mitigated':'challenge'}),json:async()=>{throw new Error('should not parse html');}},
      'Claude /v1/code/channels/:id/messages HTTP 403: cf=challenge text/html unknown'],
    [{status:403,headers:headers({'content-type':'text/plain'}),json:async()=>{throw new Error('plain');}},
      'Claude /v1/code/channels/:id/messages HTTP 403: cf=none text/plain unknown'],
    [{status:403,get headers(){throw new Error('broken');},json:async()=>({error:{type:'permission_error'}})}, null],
  ]) {
    const cf=duetFixture({[DUET_POST]:()=>resp});
    await cf.connect();await cf.config({type:'kind',kind:'duet'});
    const cfr=await cf.action('send_to_agent',{message:'test'});
    assert.equal(cfr.code,'PERMISSION_DENIED');assert.match(cfr.message,/browser verification/);
    assert.equal((await cf.config({type:'status'})).duetBlocked,false);
    if (expectedLog) assert.ok(cf.errors.includes(expectedLog),cf.errors.join('\n'));
  }
  // Snake_case error codes stay intact while reflected cookies and sk-ant- tokens are redacted.
  const sec=duetFixture({[DUET_POST]:()=>({...json({error:{type:'org_policy_blocked',code:'session_stale_relogin',message:'Bad secret-cookie and sessionKey=abc123; sk-ant-sid01-xyz on '+CHANNEL}},403),
    headers:headers({'content-type':'application/json'})})});
  await sec.connect();await sec.config({type:'kind',kind:'duet'});
  await sec.action('send_to_agent',{message:'test'});
  assert.ok(sec.errors.includes('Claude /v1/code/channels/:id/messages HTTP 403: cf=none application/json org_policy_blocked/session_stale_relogin: Bad :secret and :secret; :secret on :id'),sec.errors.join('\n'));
  assert.ok(!sec.errors.some(e=>/secret-cookie|abc123|sk-ant-/.test(e)));
  // GET /v1/code/ 403 and chat completion 403 keep generic message; Code POST 403 gets trusted-devices copy.
  const chat403=fixture({['POST '+POST]:()=>json({error:{type:'permission_error',message:'Slack blocked'}},403)});
  await chat403.connect();assert.match((await sendChat(chat403)).message,/browser verification/);
  const get403=fixture({['GET '+CDETAIL]:()=>json({error:{type:'permission_error',message:'no'}},403)});
  await get403.connect();assert.match((await sendCode(get403)).message,/browser verification/);
  const code403=fixture({['POST '+CPOST]:()=>json({error:{type:'permission_error',code:'untrusted_device',message:'no'}},403)});
  await code403.connect();assert.match((await sendCode(code403)).message,/trusted devices/);
});

test('organization trusted-devices setting and elevated Code sessions are exposed for pre-send warnings',async()=>{
  const f=fixture({
    'GET /api/organizations':()=>json([
      {uuid:ORG,name:'Personal',settings:{claude_code_trusted_devices_required:true}},
      {uuid:OTHER,name:'Team',settings:{claude_code_trusted_devices_required:false}},
      {uuid:CHAT,name:'Cowork',settings:{cowork_trusted_devices_required:true}},
    ]),
    'GET /v1/code/sessions?limit=100':()=>json({data:[
      {id:CODE,title:'Mac',security_tier:'elevated'},
      {id:'cse_plain',title:'Cloud',security_tier:'standard'},
    ],next_cursor:null}),
  });
  await f.connect();
  assert.equal((await f.config({type:'organization',id:ORG})).trustedDevices,true);
  const sessions=(await f.config({type:'list',kind:'code'})).sessions;
  assert.equal(sessions.find(s=>s.session_id==='code:'+CODE).elevated,true);
  assert.equal(sessions.find(s=>s.session_id==='code:cse_plain').elevated,undefined);
  assert.equal((await f.config({type:'organization',id:OTHER})).trustedDevices,false);
  assert.equal((await f.config({type:'organization',id:CHAT})).trustedDevices,true);
  // Existing signed-in single-org user upgraded without trustedDevices picks it up via refresh_orgs.
  const up=fixture({'GET /api/organizations':()=>json([{uuid:ORG,name:'Personal',settings:{claude_code_trusted_devices_required:true}}])});
  legacy(up,{kind:'claude',mode:'default_chat',selected:{session_id:'chat:'+CHAT,title:'Planning'}});
  assert.equal((await up.config({type:'status'})).trustedDevices,false);
  const refreshed=await up.config({type:'refresh_orgs'});
  assert.equal(refreshed.trustedDevices,true);
  assert.equal(refreshed.selected.session_id,'chat:'+CHAT);
  assert.equal((await up.config({type:'status'})).trustedDevices,true);
});

test('Duet settings distinguish current protection from a previous refusal and expose the conflict report',async()=>{
  const html=readFileSync(path.join(__dirname,'../src/config.html'),'utf8');
  const element=()=>({append(){},appendChild(){},replaceChildren(){}});
  const nodes=Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],element()]));
  let protection=true;
  const page=vm.createContext({
    document:{getElementById:id=>nodes[id],createElement:element,addEventListener(){}},
    Option:class {},
    Pebble:{addEventListener(){},sendMessage:async(_,m)=>m.type==='duet_available'
      ? {available:true,deviceProtected:protection} : {sessions:[],environments:[]}},
  });
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],page);
  page.render({configured:true,organization:ORG,organizations:[],kind:'duet',duetBlocked:true,lastConflict:'Claude HTTP 409'});
  await page.load(false);page.render();
  assert.match(nodes.destWarning.textContent,/is on for this Duet conversation/);
  assert.equal(nodes.conflictText.value,'Claude HTTP 409');
  protection=false;
  await page.load(false);page.render();
  assert.equal(nodes.destWarning.hidden,true);
  protection=null;
  await page.load(false);page.render();
  assert.match(nodes.destWarning.textContent,/previously blocked/);
  page.render({configured:false});
  assert.equal(nodes.conflictText.value,'');
});
