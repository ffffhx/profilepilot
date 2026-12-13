import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { IphoneSmsStatus } from "../../shared/phone-sms";
import type { SmsInbox } from "./sms-inbox";

const appleEpoch = Date.UTC(2001, 0, 1);
const settings = z.object({
  enabledAt: z.number().int().nonnegative(),
  cursor: z.number().int().nonnegative().nullable(),
  identity: z.string()
});
type Settings = z.infer<typeof settings>;
const sourceId = "mac-messages";

function messageId(guid: string): string {
  const id = createHash("sha256").update("mac-messages\0" + guid).digest().subarray(0, 16);
  id[6] = (id[6] & 15) | 0x80;
  id[8] = (id[8] & 63) | 0x80;
  const hex = id.toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

// Read the NSString payload of Foundation's little-endian typedstream without
// instantiating archived Objective-C objects or interpreting text attributes.
function attributedText(data: unknown): string {
  if (!(data instanceof Uint8Array)) return "";
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.subarray(2, 13).toString("ascii") !== "streamtyped") return "";
  const klass = bytes.indexOf("NSString");
  if (klass < 0) return "";
  const marker = bytes.indexOf(Buffer.from([1, 43]), klass + 8);
  if (marker < 0) return "";
  let at = marker + 2;
  let size = bytes[at++];
  if (size === 0x81 && at + 2 <= bytes.length) { size = bytes.readUInt16LE(at); at += 2; }
  else if (size === 0x82 && at + 4 <= bytes.length) { size = bytes.readUInt32LE(at); at += 4; }
  else if (size >= 0x80) return "";
  if (!size || at + size > bytes.length) return "";
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(at, at + size)); }
  catch { return ""; }
}

const readNew = `
  SELECT m.ROWID AS seq, m.guid, h.id AS sender, substr(m.text,1,65536) AS text,
         CASE WHEN coalesce(m.text,'')='' AND length(m.attributedBody)<=1048576 THEN m.attributedBody END AS body,
         978307200000 + CASE WHEN m.date > 1000000000000 THEN m.date/1000000 ELSE m.date*1000 END AS received
    FROM message m LEFT JOIN handle h ON h.ROWID=m.handle_id
   WHERE m.ROWID > ? AND m.ROWID <= ? AND m.service='SMS' AND m.is_from_me=0
     AND coalesce(m.item_type,0)=0 AND coalesce(m.associated_message_type,0)=0
     AND coalesce(m.cache_has_attachments,0)=0 AND coalesce(m.subject,'')=''
     AND (m.date >= ? OR (m.date <= 1000000000000 AND m.date >= ?))
   ORDER BY m.ROWID LIMIT 32`;

export class MacMessagesSync {
  private config?: Settings;
  private timer?: NodeJS.Timeout;
  private state: IphoneSmsStatus["state"] = "off";
  private message = "";
  private readonly file: string;

  constructor(root: string, private source: string, private inbox: Pick<SmsInbox, "receive" | "setReplaySource">) {
    this.file = path.join(root, "iphone-sms-sync.json");
    if (fs.existsSync(this.file)) {
      try {
        this.config = settings.parse(JSON.parse(fs.readFileSync(this.file, "utf8")));
        this.state = "waiting";
      } catch { this.state = "error"; this.message = "同步设置无法读取，请重新开启。"; }
    }
  }

  status(): IphoneSmsStatus { return { enabled: !!this.config, state: this.state, message: this.message }; }

  configure(enabled: boolean): IphoneSmsStatus {
    if (!enabled) {
      fs.rmSync(this.file, { force: true });
      this.inbox.setReplaySource();
      this.close(); this.config = undefined; this.state = "off"; this.message = "";
    } else {
      if (!this.config) this.save({ enabledAt: Date.now(), cursor: null, identity: "" });
      this.start();
    }
    return this.status();
  }

  private save(config: Settings): void {
    const temporary = this.file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temporary, JSON.stringify(config), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } finally { fs.rmSync(temporary, { force: true }); }
    this.config = config;
  }

  start(): void {
    if (!this.config) return;
    this.inbox.setReplaySource({ device: sourceId, since: this.config.enabledAt });
    this.poll();
    if (!this.timer) { this.timer = setInterval(() => this.poll(), 5000); this.timer.unref(); }
  }

  poll(): void {
    const config = this.config;
    if (!config) return;
    const enabledAt = config.cursor === null ? Date.now() : config.enabledAt;
    let source: DatabaseSync | undefined;
    let readingSource = true;
    try {
      const stat = fs.statSync(this.source, { bigint: true });
      // Explicitly check access to distinguish a macOS privacy denial from a malformed database.
      fs.accessSync(this.source, fs.constants.R_OK);
      const identity = stat.dev + ":" + stat.ino;
      source = new DatabaseSync(this.source, { readOnly: true });
      source.exec("PRAGMA query_only=ON; BEGIN");
      const newest = Number(source.prepare("SELECT coalesce(max(ROWID),0) AS last FROM message").get()!.last);
      const query = source.prepare(readNew);
      // First access starts at the live tail. After a replacement or truncation,
      // replay only post-enable SMS; stable GUIDs preserve idempotency.
      let cursor = config.cursor ?? newest;
      if (config.cursor !== null && (identity !== config.identity || newest < cursor)) cursor = 0;
      const since = Math.max(0, enabledAt - appleEpoch);
      const rows = cursor < newest ? query.all(cursor, newest, BigInt(since) * 1000000n, Math.floor(since / 1000)) : [];
      source.close(); source = undefined;
      readingSource = false;
      for (const row of rows) {
        const text = (typeof row.text === "string" && row.text || attributedText(row.body)).replace(/\uFFFC/g, "");
        if (text && typeof row.guid === "string" && row.guid) {
          this.inbox.receive(sourceId, "iPhone · Mac 信息", { event: "sms:received", messageId: messageId(row.guid),
            sender: String(row.sender ?? "").slice(0, 256), message: text.slice(0, 65536),
            receivedAt: Number(row.received), simNumber: null });
        }
      }
      const next = rows.length === 32 ? Number(rows[rows.length - 1].seq) : newest;
      if (config.cursor !== next || identity !== config.identity) this.save({ enabledAt, identity, cursor: next });
      this.state = "ready"; this.message = "";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const sqliteCode = ((error as { errcode?: number }).errcode ?? 0) & 255;
      if (readingSource && code === "ENOENT") {
        this.state = "missing"; this.message = "请先在 Mac 的「信息」中登录与 iPhone 相同的 Apple 账户，再开启短信转发。";
      } else if (readingSource && (code === "EACCES" || code === "EPERM" || sqliteCode === 14 || sqliteCode === 23)) {
        const bundle = process.execPath.match(/^.*?\.app(?=\/Contents\/MacOS\/)/)?.[0] ?? "ProfilePilot.app";
        this.state = "permission"; this.message = "无法打开 Mac 信息库。请在「完全磁盘访问权限」中添加 " + bundle + "，然后重新启动应用。";
      } else {
        this.state = "error"; this.message = "暂时无法同步，请检查信息库和系统安全存储。应用会自动重试。";
      }
    } finally { source?.close(); }
  }

  close(): void { clearInterval(this.timer); this.timer = undefined; }
}
