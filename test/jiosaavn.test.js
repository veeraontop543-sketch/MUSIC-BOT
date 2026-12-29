const test = require('node:test');
const assert = require('node:assert/strict');
const { desEcbDecryptBase64 } = require('../src/des');

test('decrypts JioSaavn encrypted media URLs with DES-ECB', () => {
  const encrypted = 'ID2ieOjCrwfgWvL5sXl4B1ImC5QfbsDyCbPKwfOisroCaaXWS4mAaP85ojUTlT73euUgfiB1+Vh5Gr55WmdQWhw7tS9a8Gtq';
  const url = desEcbDecryptBase64(encrypted, '38346591').toString('utf8').replace(/[\u0000-\u001f\s]+$/g, '');
  assert.equal(url, 'https://aac.saavncdn.com/534/c2681f618250c682b23b839408f930c9_96.mp4');
});
