import assert from 'node:assert/strict';
import { validateSave } from './saves.js';

const save = files => ({ format: 'robin-hood-dotc-saves', version: 1, files });
const valid = save([{ name: 'Game02.sav', data: 'AAH+/w==' }, { name: 'Input.sav', data: 'AQI=' }]);
assert.equal(validateSave(valid), valid);
assert.doesNotThrow(() => validateSave(save([])));
assert.doesNotThrow(() => validateSave(save([{ name: 'Game01.sav', data: 'AAAA'.repeat(1048576) }])));
for (const invalid of [
  { ...valid, version: 2 },
  { ...valid, format: 'memory-snapshot' },
  save([{ name: '../Game01.sav', data: 'AA==' }]),
  save([{ name: 'system.reg', data: 'AA==' }]),
  save([{ name: 'Game01.sav', data: 'AA==' }, { name: 'game01.SAV', data: 'AQ==' }]),
  save([{ name: 'Game01.sav', data: 'not base64' }]),
  save([{ name: 'Input.sav', data: 'A===' }]),
  save([null]),
  save([{ name: 'Game01.sav', data: 'AAAA'.repeat(1048577) }]),
]) assert.throws(() => validateSave(invalid));
console.log('Save format: slots/settings accepted; traversal, duplicates, malformed and oversized data rejected');
