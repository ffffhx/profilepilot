import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { z } from "zod";
import type { PhoneSmsEntry } from "../../shared/phone-sms";

const smsSchema = z.object({
  event: z.literal("sms:received"), messageId: z.string().uuid(),
  sender: z.string().max(256), message: z.string().max(65536),
  receivedAt: z.number().int().min(0).max(8640000000000000), simNumber: z.number().int().min(1).max(32).nullable()
}).strict();

export interface SmsProtection {
  encrypt(value: string): Buffer;
  decrypt(value: Buffer): string;
}

export interface PhoneSmsStoredEntry extends PhoneSmsEntry {
  sourceDevice: string;
}

const OTP_BEFORE_CODE = /(?:验证码|校验码|动态码|动态密码|确认码|安全码|登录码|认证码|短信码|授权码|口令|verification\s+code|security\s+code|one-time\s+(?:code|passcode|password)|passcode|otp|pin|code)[^\d\r\n]{0,24}?(?:[A-Z]-)?(\d{3}-\d{3}|\d{4,8})(?!\d)/i;
const OTP_AFTER_CODE = /(?<!\d)(\d{3}-\d{3}|\d{4,8})\s*(?:is\s+your\s+|为您的|是您的|为|是)?[^\r\n]{0,16}?(?:验证码|校验码|动态码|动态密码|确认码|安全码|登录码|认证码|verification\s+code|security\s+code|passcode|otp|code)/i;

/** Best-effort extraction of an SMS verification code (OTP) without false-matching dates/amounts. */
export function extractVerificationCode(message: string): string | null {
  const text = String(message || "");
  if (!text) return null;
  const match = text.match(OTP_BEFORE_CODE) || text.match(OTP_AFTER_CODE);
  if (!match) return null;
  return match[1].replace(/-/g, "");
}

/** Only receipt IDs and arrival order are searchable. All user-visible fields are encrypted. */
export class SmsInbox {
  private db?: DatabaseSync;
  private replaySource?: { device: string; since: number };
  private listeners = new Set<() => void>();
  constructor(private root: string, private protection: SmsProtection, private notify: (name: string) => void) {}
  // A rebuilt source can replay any entry from the current subscription.
  // Keep just its opaque receipt after the encrypted content ages out.
  setReplaySource(source?: { device: string; since: number }): void { this.replaySource = source; }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private database(): DatabaseSync {
    if (!this.db) {
      const db = new DatabaseSync(path.join(this.root, "sms-inbox.sqlite"));
      db.exec("CREATE TABLE IF NOT EXISTS sms (device TEXT NOT NULL, id TEXT NOT NULL, added INTEGER NOT NULL, data BLOB, UNIQUE(device,id))");
      this.db = db;
    }
    return this.db;
  }
  receive(device: string, deviceName: string, value: unknown): string {
    const sms = smsSchema.parse(value);
    const db = this.database();
    if (db.prepare("SELECT 1 FROM sms WHERE device=? AND id=?").get(device, sms.messageId)) return sms.messageId;
    const encrypted = this.protection.encrypt(JSON.stringify({ ...sms, deviceName }));
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO sms(device,id,added,data) VALUES(?,?,?,?)").run(device, sms.messageId, now, encrypted);
      db.exec("UPDATE sms SET data=NULL WHERE data IS NOT NULL AND rowid <= (SELECT rowid FROM sms ORDER BY rowid DESC LIMIT 1 OFFSET 100)");
      db.prepare("DELETE FROM sms WHERE data IS NULL AND added < ? AND (device IS NOT ? OR added < ?)")
        .run(now - 3 * 86400000, this.replaySource?.device ?? null, this.replaySource?.since ?? 0);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    try { this.notify(deviceName); } catch { /* Desktop notification settings never affect delivery. */ }
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* Subscriber errors cannot affect SMS delivery. */ }
    }
    return sms.messageId;
  }
  list(): PhoneSmsEntry[] {
    const rows = this.database().prepare("SELECT data FROM sms WHERE data IS NOT NULL ORDER BY rowid DESC LIMIT 100").all();
    return rows.map(row => JSON.parse(this.protection.decrypt(Buffer.from(row.data as Uint8Array))));
  }
  listWithSource(): PhoneSmsStoredEntry[] {
    const rows = this.database().prepare("SELECT device, data FROM sms WHERE data IS NOT NULL ORDER BY rowid DESC LIMIT 100").all();
    return rows.map(row => ({
      ...JSON.parse(this.protection.decrypt(Buffer.from(row.data as Uint8Array))),
      sourceDevice: String(row.device ?? "")
    }));
  }
  close(): void { this.listeners.clear(); this.db?.close(); this.db = undefined; }
}
