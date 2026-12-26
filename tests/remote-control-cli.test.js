const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),net=require('node:net'),crypto=require('node:crypto');
const {parseRemoteCliArgs,runRemoteCli}=require('../dist/main/remote-control-cli.js');
const {runProfilePilotCli}=require('../dist/main/profilepilot-cli.js');
const {RemoteSessionStore,RemoteControlConnection,resolveRemoteEndpointPath}=require('../dist/main/remote-control-client.js');
const session='a'.repeat(32);
const {remoteActionFeedback,saveRemoteFeedbackImages}=require('../dist/main/remote-control-cli.js');

test('remote fallback waits then observes the same target and lease without replaying input',async()=>{
  for(const operation of ['browser.action','browser.navigate','window.action']){
    const calls=[],command={kind:'execute',json:true,session,operation,params:{browserId:'browser-1',windowId:'window-2'}};
    const started=Date.now();
    const result=await remoteActionFeedback(command,{requestId:'input-receipt',result:{executed:true}},async message=>{calls.push(message);return {result:{exitCode:0,data:{version:'new',elements:[{name:'Saved'}]}}};});
    assert.ok(Date.now()-started>=450);assert.equal(result.actionOutcome,'completed');assert.equal(result.observationStatus,'available');
    assert.equal(result.observation.version,'new');assert.equal(result.requestId,'input-receipt');assert.equal(calls.length,1);
    assert.equal(calls[0].params.session,session);assert.notEqual(calls[0].params.requestId,'input-receipt');
    assert.equal(calls[0].params.operation,operation.startsWith('browser.')?'browser.observe':'window.observe');
    assert.deepEqual(calls[0].params.params,operation.startsWith('browser.')?{browserId:'browser-1'}:{windowId:'window-2'});
  }
});

test('remote preserves upstream feedback without duplicating trees or extra reads',async()=>{
  const command={kind:'execute',json:true,session,operation:'browser.action',params:{browserId:'b'}};
  for(const status of ['available','unavailable']){
    const result=await remoteActionFeedback(command,{result:{exitCode:0,data:{actionOutcome:'completed',observationStatus:status,observation:status==='available'?{version:'fresh'}:undefined,nextStep:status==='available'?'use-observation':'observe-or-check-control'}}},async()=>assert.fail('redundant read'));
    assert.equal(result.observationStatus,status);assert.equal(result.result,undefined);
  }
  for(const result of [{result:{exitCode:75,data:{ok:false,code:'STOPPED'}}},{result:{ok:false,code:'UNKNOWN'}},{executed:false},{actionOutcome:'unknown'}])assert.equal(await remoteActionFeedback(command,result,async()=>assert.fail('must not observe uncertain input')),result);
  const plain={executed:true};assert.equal(await remoteActionFeedback({...command,observeAfter:false},plain,async()=>assert.fail('opted out')),plain);
});

test('remote unavailable observations retain input completion, including target and image failures',async t=>{
  const command={kind:'execute',json:true,session,operation:'window.action',params:{windowId:'w'}};
  for(const read of [async()=>{throw Error('disconnected');},async()=>({result:{ok:false,code:'USER_IN_CONTROL'}}),async()=>({result:{ok:true}})]){
    const result=await remoteActionFeedback(command,{executed:true},read);
    assert.equal(result.actionOutcome,'completed');assert.equal(result.observationStatus,'unavailable');assert.equal(result.observation,undefined);
  }
  const missing=await remoteActionFeedback({...command,params:{}},{executed:true},async()=>assert.fail('must not guess target'));
  assert.equal(missing.observationStatus,'unavailable');
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'remote-feedback-'));t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const output=path.join(home,'exists.png');await fs.writeFile(output,'keep');
  const result=await saveRemoteFeedbackImages({actionOutcome:'completed',observationStatus:'available',observation:{image:{mimeType:'image/png',data:'c2VjcmV0'}}},{...command,output},home);
  assert.equal(result.actionOutcome,'completed');assert.equal(result.observationStatus,'unavailable');assert.doesNotMatch(JSON.stringify(result),/c2VjcmV0/);assert.equal(await fs.readFile(output,'utf8'),'keep');
});
test('remote parser preserves exact target IDs and requires deliberate profile deletion and action JSON',()=>{
  assert.equal(parseRemoteCliArgs(['browser','navigate','--session',session,'--browser','b','--tab','t12']).params.tabId,'t12');
  assert.equal(parseRemoteCliArgs(['profile','rename','--session',session,'--profile','isolated:test','--name','中文 & $() `']).params.name,'中文 & $() `');
  assert.throws(()=>parseRemoteCliArgs(['profile','delete','--session',session,'--profile','isolated:test']),/--yes/);
  assert.throws(()=>parseRemoteCliArgs(['window','action','--session',session]),/JSON/);
  assert.throws(()=>parseRemoteCliArgs(['browser','navigate','--session',session,'--browser','b','--tab','t1','--url','https://example.com']),/URL/);
  assert.throws(()=>parseRemoteCliArgs(['connect','id','--lease-seconds','0']),/租约/);
});
test('top-level remote help routes without requiring the ProfilePilot application',async()=>{
  let output='';const code=await runProfilePilotCli(['remote','--help'],{stdout:{write:s=>output+=s},stderr:{write:()=>{}}},{request:()=>{throw new Error('Must not start App');}});
  assert.equal(code,0);assert.match(output,/ppilot remote/);assert.match(output,/disconnect/);
});
test('real CLI transport stores lease credentials privately, writes image files, reports stops and refuses stale servers',async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'ppilot-remote-'));const token='b'.repeat(64),leaseToken='c'.repeat(64),endpoint=path.join(home,'endpoint.json');
  const address=process.platform==='win32'?'\\\\.\\pipe\\ClipRelay-AI-'+crypto.randomBytes(16).toString('hex'):path.join(home,'test.sock');
  let supported=true,fail=false;const seen=[],sockets=new Set();
  const server=net.createServer(socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.setEncoding('utf8');let buffer='';
    socket.on('data',chunk=>{buffer+=chunk;let at;while((at=buffer.indexOf('\n'))>=0){const message=JSON.parse(buffer.slice(0,at));buffer=buffer.slice(at+1);seen.push(message);let result;
      if(message.token){assert.equal(message.token,token);result={protocol:1,...supported?{cliLeaseProtocol:1}:{}};}
      else if(message.method==='connect')result={session,leaseToken,deviceId:'paired:test',name:'fixture',expiresAt:Date.now()+300000,leaseSeconds:300};
      else if(message.method==='disconnect')result={closed:true};
      else if(fail)result={result:{exitCode:75,data:{ok:false,code:'AGENT_USER_IN_CONTROL'}}};
      else result={requestId:message.params.requestId,result:{image:{mimeType:'image/png',data:Buffer.from('fixture pixels').toString('base64')}}};
      socket.write(JSON.stringify({id:message.id,ok:true,result})+'\n');
    }});
  });await new Promise(resolve=>server.listen(address,resolve));await fs.writeFile(endpoint,JSON.stringify({protocol:1,address,token}));
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));await fs.rm(home,{recursive:true,force:true});});
  const run=async args=>{let output='';const code=await runRemoteCli([...args,'--json'],{stdout:{write:s=>output+=s},stderr:{write:()=>{}}},{homeDir:home,env:{...process.env,PROFILEPILOT_REMOTE_ENDPOINT:endpoint}});assert.ok(!output.includes(token));assert.ok(!output.includes(leaseToken));return {code,data:JSON.parse(output)};};
  const opened=await run(['connect','paired:test']);assert.equal(opened.code,0);assert.equal(opened.data.session,session);
  const store=new RemoteSessionStore(home);assert.equal((await store.read(session)).leaseToken,leaseToken);
  const image=await run(['window','screenshot','--session',session,'--window','w']);assert.equal(image.code,0);assert.equal(await fs.readFile(image.data.result.image.path,'utf8'),'fixture pixels');assert.equal(image.data.result.image.data,undefined);
  assert.ok(seen.some(m=>m.client==='cli'&&m.session===session&&m.leaseToken===leaseToken));
  fail=true;assert.equal((await run(['windows','--session',session])).code,75);
  assert.equal((await run(['disconnect','--session',session])).code,0);assert.deepEqual((await store.list()).sessions,[]);
  supported=false;assert.equal((await run(['devices'])).code,69);
});

test('resolveRemoteEndpointPath discovers macOS ClipRelay endpoint with env override, managed-HOME fallback, and Windows parity',()=>{
  const explicit=resolveRemoteEndpointPath({platform:'darwin',env:{PROFILEPILOT_REMOTE_ENDPOINT:'/custom/ai-endpoint.json',HOME:'/agent/home'},systemHomeDir:()=>'/Users/real',exists:()=>false});
  assert.equal(explicit,'/custom/ai-endpoint.json');

  const customHome=path.resolve('/Users/custom');
  const realHome=path.resolve('/Users/real');
  const missingHome=path.resolve('/Users/missing');

  const macEnvHome=path.join(customHome,'Library','Application Support','ClipRelay','ai-endpoint.json');
  assert.equal(
    resolveRemoteEndpointPath({platform:'darwin',env:{HOME:customHome},systemHomeDir:()=>realHome,exists:p=>p===macEnvHome}),
    macEnvHome
  );

  // Managed Agent environment: $HOME is overridden, real UID home has ClipRelay's ai-endpoint.json.
  const macRealHome=path.join(realHome,'Library','Application Support','ClipRelay','ai-endpoint.json');
  assert.equal(
    resolveRemoteEndpointPath({platform:'darwin',env:{HOME:path.join(realHome,'.persona','profile','home')},systemHomeDir:()=>realHome,exists:p=>p===macRealHome}),
    macRealHome
  );

  // When missing on macOS, returns non-empty path so diagnostics report REMOTE_APP_NOT_RUNNING instead of REMOTE_PLATFORM_UNAVAILABLE.
  const macMissing=resolveRemoteEndpointPath({platform:'darwin',env:{HOME:missingHome},systemHomeDir:()=>missingHome,exists:()=>false});
  assert.equal(macMissing,path.join(missingHome,'Library','Application Support','ClipRelay','ai-endpoint.json'));

  // Windows parity.
  assert.equal(
    resolveRemoteEndpointPath({platform:'win32',env:{LOCALAPPDATA:'C:\\Users\\demo\\AppData\\Local'}}),
    path.join('C:\\Users\\demo\\AppData\\Local','ClipRelay','ai-endpoint.json')
  );
  assert.equal(resolveRemoteEndpointPath({platform:'win32',env:{}}),'');

  // Unsupported OS without override stays unavailable.
  assert.equal(resolveRemoteEndpointPath({platform:'linux',env:{HOME:'/home/demo'}}),'');
});

test('macOS RemoteControlConnection gives accurate missing-app diagnostics, validates Unix socket path, and connects via real-home fallback',async t=>{
  if(process.platform==='win32')return;
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'pp-mac-ep-'));
  const fakeAgentHome=path.join(root,'agent-home');
  const fakeRealHome=path.join(root,'real-home');
  await fs.mkdir(fakeAgentHome,{recursive:true});
  await fs.mkdir(fakeRealHome,{recursive:true});
  t.after(()=>fs.rm(root,{recursive:true,force:true}));

  // 1. Missing ai-endpoint.json on darwin reports REMOTE_APP_NOT_RUNNING (never REMOTE_PLATFORM_UNAVAILABLE).
  const missingConn=new RemoteControlConnection({HOME:fakeAgentHome},{platform:'darwin',systemHomeDir:()=>fakeRealHome});
  await assert.rejects(
    missingConn.start(),
    err=>err.code==='REMOTE_APP_NOT_RUNNING'&&/macOS ClipRelay/.test(err.message)
  );

  // 2. Relative / non-absolute socket address is rejected as REMOTE_INVALID_ENDPOINT.
  const clipDir=path.join(fakeRealHome,'Library','Application Support','ClipRelay');
  await fs.mkdir(clipDir,{recursive:true});
  const endpointFile=path.join(clipDir,'ai-endpoint.json');
  const token='d'.repeat(64);
  await fs.writeFile(endpointFile,JSON.stringify({protocol:1,address:'relative.sock',token}),{mode:0o600});
  const badAddrConn=new RemoteControlConnection({HOME:fakeAgentHome},{platform:'darwin',systemHomeDir:()=>fakeRealHome});
  await assert.rejects(badAddrConn.start(),{code:'REMOTE_INVALID_ENDPOINT'});

  // 3. Real Unix socket discovered via real-home fallback when $HOME is overridden (no PROFILEPILOT_REMOTE_ENDPOINT).
  const sockPath=path.join(root,'ai-0123456789abcdef.sock');
  const sockets=new Set();
  const server=net.createServer(socket=>{
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));
    socket.setEncoding('utf8');let buffer='';
    socket.on('data',chunk=>{
      buffer+=chunk;let at;
      while((at=buffer.indexOf('\n'))>=0){
        const msg=JSON.parse(buffer.slice(0,at));buffer=buffer.slice(at+1);
        if(msg.token){
          if(msg.token!==token){socket.destroy();return;}
          socket.write(JSON.stringify({id:msg.id,ok:true,result:{protocol:1,cliLeaseProtocol:1}})+'\n');
        }else if(msg.method==='devices'){
          socket.write(JSON.stringify({id:msg.id,ok:true,result:{devices:[{id:'paired:win-box',name:'Win Box',connectable:true}]}})+'\n');
        }
      }
    });
  });
  await new Promise(resolve=>server.listen(sockPath,resolve));
  t.after(async()=>{for(const s of sockets)s.destroy();await new Promise(resolve=>server.close(resolve));});
  await fs.writeFile(endpointFile,JSON.stringify({protocol:1,address:sockPath,token}),{mode:0o600});

  const conn=new RemoteControlConnection({HOME:fakeAgentHome},{platform:'darwin',systemHomeDir:()=>fakeRealHome});
  await conn.start();
  try{
    const devices=await conn.call({method:'devices'});
    assert.deepEqual(devices,{devices:[{id:'paired:win-box',name:'Win Box',connectable:true}]});
  }finally{conn.close();}

  // 4. Stale / wrong token rejected by server closes socket cleanly with REMOTE_OUTCOME_UNKNOWN.
  await fs.writeFile(endpointFile,JSON.stringify({protocol:1,address:sockPath,token:'e'.repeat(64)}),{mode:0o600});
  const wrongTokenConn=new RemoteControlConnection({HOME:fakeAgentHome},{platform:'darwin',systemHomeDir:()=>fakeRealHome});
  await assert.rejects(wrongTokenConn.start(),{code:'REMOTE_OUTCOME_UNKNOWN'});
  wrongTokenConn.close();
});
