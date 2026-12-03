import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {parseTerrainBatch,validateTerrainResponse} from '../src/local-terrain.js';
const key = 'terrain-mask/' + 'a'.repeat(64);
const batch = {attachmentId:'attached',mapId:'world',viewportRevision:2,cells:[{x:1,y:2,maskAssetKey:key}]};
test('accepts bounded scoped requests and rejects duplicate or malformed cells', () => {
  assert.deepEqual(parseTerrainBatch(batch),batch);
  assert.throws(() => parseTerrainBatch({...batch,cells:[...batch.cells,...batch.cells]}));
  assert.throws(() => parseTerrainBatch({...batch,cells:Array(65).fill(batch.cells[0])}));
  assert.throws(() => parseTerrainBatch({...batch,cells:[{x:1,y:2,maskAssetKey:'bad'}]}));
});
test('validates exact binding, encoded bytes, hash and response scope', () => {
  const bytes=Buffer.from('RIFF0000WEBPabc');
  const file={maskAssetKey:key,sha256:createHash('sha256').update(bytes).digest('hex'),data:bytes.toString('base64')};
  const result={ok:true,attachmentId:'attached',mapId:'world',viewportRevision:2,files:[file]};
  assert.deepEqual(validateTerrainResponse(batch,result),{files:[file]});
  assert.throws(() => validateTerrainResponse(batch,{...result,viewportRevision:3}));
  assert.throws(() => validateTerrainResponse(batch,{...result,files:[{...file,sha256:'0'.repeat(64)}]}));
  assert.throws(() => validateTerrainResponse(batch,{...result,files:[]}));
});

test('local bridge to real Java scoped terrain fixture', {skip: !process.env.INCARNATE_LOCAL_FIXTURE_PORT, timeout: 30000}, async () => {
  const {startBrowserBridgeServer}=await import('../src/browser-server.js');
  const {WebSocket}=await import('ws');
  const {once}=await import('node:events');
  const {randomUUID}=await import('node:crypto');
  const origin='http://127.0.0.1:4174', token='fixture-bridge-token', id=randomUUID();
  const bridge=await startBrowserBridgeServer({aiHost:'127.0.0.1',aiPort:Number(process.env.INCARNATE_LOCAL_FIXTURE_PORT),wsHost:'127.0.0.1',wsPort:0,
    account:process.env.INCARNATE_LOCAL_FIXTURE_ACCOUNT!,keyLabel:process.env.INCARNATE_LOCAL_FIXTURE_LABEL!,keyPath:process.env.INCARNATE_LOCAL_FIXTURE_KEY!,
    character:'GuardHero',radius:6,sessionToken:token,allowedOrigin:origin});
  const ws=new WebSocket(`ws://127.0.0.1:${bridge.port}/?token=${token}&browserSessionId=${id}`,{headers:{origin}});
  const ready=new Promise<string>((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('fixture timeout')),10000);
    ws.on('message',data=>{const p=JSON.parse(String(data)); if(p.type==='viewport' && typeof p.gatewayAttachmentId==='string'){clearTimeout(timer);resolve(p.gatewayAttachmentId);}}); ws.on('error',reject);});
  try {
    await once(ws,'open');ws.send(JSON.stringify({type:'client_capabilities',layeredTerrainV1:true,assetDeliveryVersion:3}));const attachment=await ready;
    const response=await fetch(`http://127.0.0.1:${bridge.port}/play/terrain-masks`,{method:'POST',headers:{origin,authorization:`Bearer ${token}`,
      'x-incarnate-browser-session':id,'content-type':'application/json'},body:JSON.stringify({attachmentId:attachment,
      mapId:'town',viewportRevision:1,cells:[{x:1,y:2,maskAssetKey:'terrain-mask/'+'a'.repeat(64)}]})});
    assert.equal(response.status,200);assert.equal((await response.json() as {files:unknown[]}).files.length,1);
  } finally {ws.close();await bridge.close();}
});
