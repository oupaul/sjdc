const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const { nextJobNo, AUTO_NO } = require('../src/store');

test('自動編號按月遞增', () => {
  assert.strictEqual(nextJobNo(new Date(2026, 11, 25)), 'M2612-0001');
  assert.strictEqual(nextJobNo(new Date(2026, 11, 31)), 'M2612-0002');
  assert.strictEqual(nextJobNo(new Date(2027, 0, 1)), 'M2701-0001');
  assert.ok(AUTO_NO.test('M2612-0001'));
  assert.ok(!AUTO_NO.test('2612000004'));
});
