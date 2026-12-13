const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { loadCli } = require('./cli-test-build.cjs');
const { MacMessagesSync } = loadCli('src/main/phones/mac-messages.ts');
const { SmsInbox } = loadCli('src/main/phones/sms-inbox.ts');

const schema = `PRAGMA journal_mode=WAL;
  CREATE TABLE handle (id TEXT);
  INSERT INTO handle VALUES ('test sender');
  CREATE TABLE message (guid TEXT, handle_id INTEGER, service TEXT, is_from_me INTEGER,
    item_type INTEGER, associated_message_type INTEGER, text TEXT, attributedBody BLOB, date INTEGER,
    cache_has_attachments INTEGER, subject TEXT)`;
const epoch = Date.UTC(2001, 0, 1);
// NSArchiver.archivedData(withRootObject: NSAttributedString(string: "合成 test 😀"))
const archive = Buffer.from('040b73747265616d747970656481e803840140848484124e5341747472696275746564537472696e67008484084e534f626a656374008592848484084e53537472696e67019484012b10e59088e68890207465737420f09f98808684026949010a928484840c4e5344696374696f6e6172790094840169008686', 'hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-mac-sms-'));
  const file = path.join(root, 'chat.db');
  const notices = [];
  let locked = false;
  const inbox = new SmsInbox(root, {
    encrypt(value) { if (locked) throw Error('locked'); return Buffer.from(value); },
    decrypt: buffer => buffer.toString()
  }, name => notices.push(name));
  let sync = new MacMessagesSync(root, file, inbox);
  let db;
  t.after(() => { sync.close(); db?.close(); inbox.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    file, root, notices, inbox,
    get sync() { return sync; },
    create() { db = new DatabaseSync(file); db.exec(schema); },
    replaceDatabase() { db.close(); fs.renameSync(file, file + '.old'); this.create(); },
    restart() { sync.close(); sync = new MacMessagesSync(root, file, inbox); sync.start(); },
    lock(value) { locked = value; },
    add(text, { service = 'SMS', sent = 0, type = 0, reaction = 0, body = null, guid = randomUUID(), receivedAt = Date.now(), seconds = false, attachments = 0, subject = null } = {}) {
      const date = seconds ? Math.floor((receivedAt - epoch) / 1000) : BigInt(receivedAt - epoch) * 1000000n;
      db.prepare('INSERT INTO message VALUES (?,1,?,?,?,?,?,?,?,?,?)').run(guid, service, sent, type, reaction, text, body, date, attachments, subject);
    }
  };
}

test('starts at the live tail, reads inbound SMS/RCS and previewed text from the WAL, and filters other Messages traffic', t => {
  const f = fixture(t);
  assert.equal(f.sync.status().state, 'off');
  f.sync.start();
  assert.deepEqual(fs.readdirSync(f.root), []);
  f.create();
  f.add('history');
  assert.equal(f.sync.configure(true).state, 'ready');
  const receivedAt = Date.now();
  f.add('普通短信'.repeat(500), { receivedAt });
  f.add(null, { body: archive, seconds: true });
  f.add('iMessage', { service: 'iMessage' });
  f.add('RCS verification code 654321', { service: 'RCS' });
  f.add('sent', { sent: 1 });
  f.add('reaction', { reaction: 2001 });
  f.add('system', { type: 1 });
  f.add('SMS with link preview https://example.com code 112233', { attachments: 1 });
  f.add('\uFFFC', { attachments: 1 });
  f.add('MMS with a subject', { subject: 'subject' });
  f.add('old iCloud backfill', { receivedAt: Date.now() - 3600000 });
  f.add('\uFFFC');
  f.sync.poll();
  const [previewSms, rcsSms, attributed, ordinary] = f.inbox.list();
  assert.equal(f.notices.length, 4);
  assert.equal(previewSms.message, 'SMS with link preview https://example.com code 112233');
  assert.equal(rcsSms.message, 'RCS verification code 654321');
  assert.equal(attributed.message, '合成 test 😀');
  assert.equal(ordinary.message, '普通短信'.repeat(500));
  assert.equal(ordinary.receivedAt, receivedAt);
  assert.equal(ordinary.sender, 'test sender');
  assert.equal(ordinary.simNumber, null);
  assert.equal(ordinary.deviceName, 'iPhone · Mac 信息');
});

test('checkpoints after durable inbox delivery and paginates on restart', t => {
  const f = fixture(t);
  f.create();
  f.sync.configure(true);
  const guid = randomUUID();
  f.add('same SMS', { guid });
  f.add('same SMS', { guid });
  f.lock(true);
  f.sync.poll();
  assert.equal(f.sync.status().state, 'error');
  assert.equal(f.inbox.list().length, 0);
  f.sync.close();
  for (let i = 0; i < 40; i++) f.add('while offline ' + i);
  f.lock(false);
  f.restart();
  assert.equal(f.notices.length, 31);
  f.sync.poll();
  f.restart();
  assert.equal(f.notices.length, 41);
  assert.equal(f.inbox.list()[0].message, 'while offline 39');
  f.sync.configure(false);
  f.add('received while disabled');
  f.restart();
  assert.equal(f.sync.status().state, 'off');
  f.sync.configure(true);
  f.add('received after reconnect');
  f.sync.poll();
  assert.equal(f.notices.length, 42);
  assert.equal(f.inbox.list()[0].message, 'received after reconnect');
  assert.ok(!f.inbox.list().some(sms => sms.message === 'received while disabled'));
});

test('recovers after a missing Messages database and keeps source GUIDs stable across replacement', t => {
  const f = fixture(t);
  assert.equal(f.sync.configure(true).state, 'missing');
  assert.ok(!fs.existsSync(f.file));
  f.create();
  f.add('already present at first connection');
  f.sync.poll();
  assert.equal(f.sync.status().state, 'ready');
  const guid = randomUUID();
  f.add('keep once', { guid });
  f.sync.poll();
  f.replaceDatabase();
  f.add('history', { receivedAt: Date.UTC(2020, 0, 1) });
  f.add('keep once', { guid });
  f.add('new');
  f.sync.poll();
  assert.deepEqual(f.inbox.list().map(sms => sms.message), ['new', 'keep once']);
});

test('reports a macOS privacy denial and starts at the tail once access becomes available', t => {
  const f = fixture(t);
  f.create();
  const access = fs.accessSync;
  const denied = t.mock.method(fs, 'accessSync', (...args) => {
    if (args[0] === f.file) throw Object.assign(Error('permission denied'), { code: 'EPERM' });
    return access(...args);
  });
  assert.equal(f.sync.configure(true).state, 'permission');
  f.add('before access was granted');
  denied.mock.restore();
  f.sync.poll();
  assert.equal(f.sync.status().state, 'ready');
  assert.equal(f.inbox.list().length, 0);
});

test('a restored Messages database does not re-notify aged-out SMS during the same subscription', t => {
  const f = fixture(t);
  const clock = t.mock.method(Date, 'now', () => Date.UTC(2025, 1, 1));
  f.create();
  f.sync.configure(true);
  const guid = randomUUID(), receivedAt = Date.now();
  f.add('old receipt', { guid, receivedAt });
  for (let i = 0; i < 101; i++) f.add('newer ' + i);
  for (let i = 0; i < 4; i++) f.sync.poll();
  clock.mock.mockImplementation(() => receivedAt + 5 * 86400000);
  f.add('after retention');
  f.sync.poll();
  f.replaceDatabase();
  f.add('old receipt', { guid, receivedAt });
  f.add('after restore');
  f.sync.poll();
  assert.equal(f.notices.length, 104);
  assert.equal(f.inbox.list().length, 100);
  assert.equal(f.inbox.list()[0].message, 'after restore');
  assert.ok(!f.inbox.list().some(sms => sms.message === 'old receipt'));
});
