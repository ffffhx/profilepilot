import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export class CaptchaError extends Error {
  constructor(readonly code: string, message: string, readonly exitCode = 1, readonly taskId?: number) { super(message); }
}
export interface CaptchaResult { status: "processing" | "ready"; solution?: Record<string, unknown>; cost?: string; }
export type CaptchaKind = "turnstile" | "hcaptcha" | "recaptcha-v2" | "mtcaptcha";
export type CaptchaProviderName = "2captcha" | "anticaptcha" | "capsolver" | "capmonster";
export const captchaProviderNames: CaptchaProviderName[] = ["2captcha", "anticaptcha", "capsolver", "capmonster"];
export function isCaptchaProviderName(value: string): value is CaptchaProviderName {
  return (captchaProviderNames as string[]).includes(value);
}
export interface CaptchaProxy {
  type: "http" | "socks4" | "socks5"; address: string; port: number; login?: string; password?: string;
}
export interface CaptchaProvider {
  name?: string;
  supports?: (kind: CaptchaKind) => boolean;
  taskType?: (kind: CaptchaKind, proxied: boolean) => string | null;
  addProxy?: (task: Record<string, unknown>, proxy: CaptchaProxy) => void;
  create(task: Record<string, unknown>): Promise<number>;
  result(taskId: number): Promise<CaptchaResult>;
  balance(): Promise<number>;
}

interface CaptchaTaskTypes { proxyless: string; proxy: string; }
interface CaptchaProviderProfile {
  origin: string;
  taskTypes: Partial<Record<CaptchaKind, CaptchaTaskTypes>>;
  proxyStyle: "fields" | "url";
}

const PROVIDER_PROFILES: Record<CaptchaProviderName, CaptchaProviderProfile> = {
  "2captcha": {
    origin: "https://api.2captcha.com", proxyStyle: "fields",
    taskTypes: {
      turnstile: { proxyless: "TurnstileTaskProxyless", proxy: "TurnstileTask" },
      hcaptcha: { proxyless: "HCaptchaTaskProxyless", proxy: "HCaptchaTask" },
      "recaptcha-v2": { proxyless: "RecaptchaV2TaskProxyless", proxy: "RecaptchaV2Task" },
      mtcaptcha: { proxyless: "MtCaptchaTaskProxyless", proxy: "MtCaptchaTask" }
    }
  },
  "anticaptcha": {
    origin: "https://api.anti-captcha.com", proxyStyle: "fields",
    taskTypes: {
      turnstile: { proxyless: "TurnstileTaskProxyless", proxy: "TurnstileTask" },
      "recaptcha-v2": { proxyless: "RecaptchaV2TaskProxyless", proxy: "RecaptchaV2Task" }
    }
  },
  "capsolver": {
    origin: "https://api.capsolver.com", proxyStyle: "url",
    taskTypes: {
      turnstile: { proxyless: "AntiTurnstileTaskProxyLess", proxy: "AntiTurnstileTask" },
      hcaptcha: { proxyless: "HCaptchaTaskProxyLess", proxy: "HCaptchaTask" },
      "recaptcha-v2": { proxyless: "ReCaptchaV2TaskProxyLess", proxy: "ReCaptchaV2Task" },
      mtcaptcha: { proxyless: "MtCaptchaTaskProxyLess", proxy: "MtCaptchaTask" }
    }
  },
  "capmonster": {
    origin: "https://api.capmonster.cloud", proxyStyle: "fields",
    taskTypes: {
      turnstile: { proxyless: "TurnstileTaskProxyless", proxy: "TurnstileTask" },
      hcaptcha: { proxyless: "HCaptchaTaskProxyless", proxy: "HCaptchaTask" },
      "recaptcha-v2": { proxyless: "RecaptchaV2TaskProxyless", proxy: "RecaptchaV2Task" },
      mtcaptcha: { proxyless: "MTCaptchaTask", proxy: "MTCaptchaTask" }
    }
  }
};

export function captchaProviderName(value: string | undefined, env: NodeJS.ProcessEnv = process.env): CaptchaProviderName {
  const raw = (value || env.PROFILEPILOT_CAPTCHA_PROVIDER || "2captcha").trim().toLowerCase();
  if (!isCaptchaProviderName(raw)) throw new CaptchaError("CAPTCHA_CONFIG", `不支持的验证码服务商：${raw}。支持：${captchaProviderNames.join(", ")}。`, 64);
  return raw;
}

export function captchaKey(env: NodeJS.ProcessEnv, provider: CaptchaProviderName = "2captcha"): string {
  const specific = provider === "2captcha" ? "TWOCAPTCHA_API_KEY"
    : provider === "anticaptcha" ? "ANTICAPTCHA_API_KEY"
      : provider === "capsolver" ? "CAPSOLVER_API_KEY" : "CAPMONSTER_API_KEY";
  let key = env.PROFILEPILOT_CAPTCHA_API_KEY || env[specific];
  if (!key && env.PROFILEPILOT_CAPTCHA_API_KEY_FILE) {
    try { key = readFileSync(env.PROFILEPILOT_CAPTCHA_API_KEY_FILE, "utf8").replace(/^\uFEFF/, "").trim(); }
    catch { throw new CaptchaError("CAPTCHA_CONFIG", "无法读取 PROFILEPILOT_CAPTCHA_API_KEY_FILE。", 64); }
  }
  if (!key?.trim()) throw new CaptchaError("CAPTCHA_CONFIG", `请设置 PROFILEPILOT_CAPTCHA_API_KEY 或 PROFILEPILOT_CAPTCHA_API_KEY_FILE（${provider}），也可以使用 ${specific}。`, 64);
  return key.trim();
}

export function captchaProxy(env: NodeJS.ProcessEnv): CaptchaProxy | undefined {
  const raw = env.PROFILEPILOT_CAPTCHA_PROXY_URL?.trim();
  if (raw) {
    let url: URL;
    try { url = new URL(raw); }
    catch { throw new CaptchaError("CAPTCHA_CONFIG", "PROFILEPILOT_CAPTCHA_PROXY_URL 无效。", 64); }
    const protocol = url.protocol.replace(/:$/, "").toLowerCase();
    const type = protocol === "http" || protocol === "https" ? "http"
      : protocol === "socks4" || protocol === "socks4a" ? "socks4"
        : protocol === "socks5" || protocol === "socks5h" ? "socks5" : "";
    const port = Number(url.port);
    if (!type || !url.hostname || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new CaptchaError("CAPTCHA_CONFIG", "PROFILEPILOT_CAPTCHA_PROXY_URL 需要 http:// 或 socks4:// / socks5:// 且包含端口。", 64);
    }
    let login: string | undefined, password: string | undefined;
    try {
      login = url.username ? decodeURIComponent(url.username) : undefined;
      password = url.password ? decodeURIComponent(url.password) : undefined;
    } catch { throw new CaptchaError("CAPTCHA_CONFIG", "PROFILEPILOT_CAPTCHA_PROXY_URL 的用户名或密码编码无效。", 64); }
    return { type, address: url.hostname, port, ...(login ? { login } : {}), ...(password ? { password } : {}) };
  }
  const address = env.PROFILEPILOT_CAPTCHA_PROXY_ADDRESS?.trim();
  if (!address) return undefined;
  const type = (env.PROFILEPILOT_CAPTCHA_PROXY_TYPE || "http").trim().toLowerCase();
  if (!["http", "socks4", "socks5"].includes(type)) throw new CaptchaError("CAPTCHA_CONFIG", "PROFILEPILOT_CAPTCHA_PROXY_TYPE 只能是 http、socks4 或 socks5。", 64);
  const port = Number(env.PROFILEPILOT_CAPTCHA_PROXY_PORT);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new CaptchaError("CAPTCHA_CONFIG", "PROFILEPILOT_CAPTCHA_PROXY_PORT 需要 1–65535。", 64);
  const login = env.PROFILEPILOT_CAPTCHA_PROXY_LOGIN, password = env.PROFILEPILOT_CAPTCHA_PROXY_PASSWORD;
  return { type: type as CaptchaProxy["type"], address, port, ...(login ? { login } : {}), ...(password ? { password } : {}) };
}

export function defaultCaptchaTaskType(kind: CaptchaKind, proxied: boolean): string {
  const types = PROVIDER_PROFILES["2captcha"].taskTypes[kind];
  if (!types) throw new CaptchaError("CAPTCHA_PROVIDER_UNSUPPORTED", `不支持的验证码类型：${kind}。`, 64);
  return proxied ? types.proxy : types.proxyless;
}

export function applyCaptchaProxy(task: Record<string, unknown>, proxy: CaptchaProxy) {
  task.proxyType = proxy.type;
  task.proxyAddress = proxy.address;
  task.proxyPort = proxy.port;
  if (proxy.login) task.proxyLogin = proxy.login;
  if (proxy.password) task.proxyPassword = proxy.password;
}

function capSolverProxy(proxy: CaptchaProxy): string {
  return `${proxy.type}:${proxy.address}:${proxy.port}${proxy.login ? `:${proxy.login}` : ""}${proxy.password ? `:${proxy.password}` : ""}`;
}

// Fixed HTTPS destination, no redirects or automatic createTask retries. Never
// surface remote error descriptions: they can echo the API key or task data.
function httpCaptchaProvider(name: CaptchaProviderName, key: string, fetcher: typeof fetch = fetch): CaptchaProvider {
  const profile = PROVIDER_PROFILES[name];
  async function post(method: string, body: Record<string, unknown>): Promise<any> {
    let value: any;
    try {
      const response = await fetcher(`${profile.origin}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientKey: key, ...body }), redirect: "error", signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error("HTTP failure");
      value = await response.json();
    } catch {
      throw new CaptchaError("CAPTCHA_NETWORK_UNCERTAIN", "解题接口连接失败或响应无效；不会自动重提付费任务。", 75);
    }
    if (!value || !Number.isInteger(value.errorId)) throw new CaptchaError("CAPTCHA_RESPONSE_INVALID", "解题接口响应无效；不会自动重提任务。", 75);
    if (value.errorId !== 0) {
      // Numeric ID only, rather than trusting provider-controlled strings.
      throw new CaptchaError("CAPTCHA_PROVIDER_ERROR", `${name} 返回错误 ${value.errorId}；请检查余额、任务参数或服务商后台。`);
    }
    return value;
  }
  return {
    name,
    supports: kind => Boolean(profile.taskTypes[kind]),
    taskType: (kind, proxied) => {
      const types = profile.taskTypes[kind];
      return types ? (proxied ? types.proxy : types.proxyless) : null;
    },
    addProxy: (task, proxy) => {
      if (profile.proxyStyle === "url") task.proxy = capSolverProxy(proxy);
      else applyCaptchaProxy(task, proxy);
    },
    async create(task) {
      const value = await post("createTask", { task });
      if (!Number.isSafeInteger(value.taskId) || value.taskId <= 0) throw new CaptchaError("CAPTCHA_RESPONSE_INVALID", "服务商未返回有效任务编号；请检查后台，勿重复提交。", 75);
      return value.taskId;
    },
    async result(taskId) {
      const value = await post("getTaskResult", { taskId });
      if (value.status === "processing") return { status: "processing" };
      if (value.status !== "ready" || !value.solution || typeof value.solution !== "object" || Array.isArray(value.solution)) throw new CaptchaError("CAPTCHA_RESPONSE_INVALID", "解题结果格式无效。", 75, taskId);
      return { status: "ready", solution: value.solution, ...(typeof value.cost === "string" && /^\d+(\.\d+)?$/.test(value.cost) ? { cost: value.cost } : {}) };
    },
    async balance() {
      const value = await post("getBalance", {});
      if (typeof value.balance !== "number" || !Number.isFinite(value.balance) || value.balance < 0) throw new CaptchaError("CAPTCHA_RESPONSE_INVALID", "余额响应格式无效。");
      return value.balance;
    }
  };
}

export function twoCaptcha(key: string, fetcher: typeof fetch = fetch): CaptchaProvider {
  return httpCaptchaProvider("2captcha", key, fetcher);
}

export function captchaProviderFromEnv(name: CaptchaProviderName, env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch): CaptchaProvider {
  return httpCaptchaProvider(name, captchaKey(env, name), fetcher);
}

export const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

// A write-once reservation precedes the paid request. If the process dies or
// loses the response, its reservation remains uncertain instead of re-billing.
// Store neither credentials, page URLs, proxy passwords nor solution tokens.
export async function createOnce(root: string, identity: string, task: Record<string, unknown>, provider: CaptchaProvider): Promise<number> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, `${hash(identity)}.json`);
  const digest = hash(JSON.stringify(task));
  try { writeFileSync(file, JSON.stringify({ digest, status: "creating", at: new Date().toISOString() }), { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let receipt;
    try { receipt = JSON.parse(readFileSync(file, "utf8")); }
    catch { throw new CaptchaError("CAPTCHA_SUBMISSION_UNCERTAIN", "同一任务正在提交或回执不完整；请检查服务商后台，勿重复付费。", 75); }
    if (receipt.digest !== digest) throw new CaptchaError("CAPTCHA_REQUEST_CONFLICT", "该 request-id 已用于不同的任务参数。", 64);
    if (Number.isSafeInteger(receipt.taskId) && receipt.taskId > 0) return receipt.taskId;
    throw new CaptchaError("CAPTCHA_SUBMISSION_UNCERTAIN", "同一任务已尝试提交，结果尚未确认；请检查服务商后台，勿重复付费。", 75);
  }
  const taskId = await provider.create(task);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ digest, status: "submitted", taskId, at: new Date().toISOString() }), { mode: 0o600 });
    renameSync(temporary, file);
  } catch { throw new CaptchaError("CAPTCHA_RECEIPT_FAILED", "任务已提交，但本地回执保存失败；用 taskId 查询，勿重复提交。", 75, taskId); }
  return taskId;
}
