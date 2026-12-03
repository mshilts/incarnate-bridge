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
