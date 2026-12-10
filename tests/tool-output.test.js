const test = require('node:test');
const assert = require('node:assert/strict');
const { IphoneTools } = require('../dist/main/phones/iphone-tools.js');
const { Adb } = require('../dist/main/phones/adb.js');
const { execPortableCommand, execPortableCommandSync } = require('../dist/main/portable-command.js');

const size = 3 * 1024 * 1024;
const args = ['-e', `process.stderr.write('e'.repeat(${size})); process.stdout.write('x'.repeat(${size}))`];
test('go-ios and ADB capture multi-MiB stdout and stderr without truncation', async () => {
  const iphone = new IphoneTools('', 'darwin');
  iphone.executable = () => process.execPath;
  const adb = new Adb(process.execPath);
  for (const result of [await iphone.run(args), await adb.run(args), await adb.runBinary(args)]) {
    assert.equal(result.length, size);
    assert.equal(result.toString().slice(-1), 'x');
  }
});
test('portable buffered calls handle large output and preserve explicit tighter limits', async () => {
  const opts = { encoding: 'utf8' };
  assert.equal((await execPortableCommand(process.execPath, args, opts)).length, size);
  assert.equal(execPortableCommandSync(process.execPath, args, opts).length, size);
  await assert.rejects(execPortableCommand(process.execPath, args, { ...opts, maxBuffer: 1024 }), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
});
