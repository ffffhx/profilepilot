import { controlRecovery, parseControlRecovery, type ControlRecovery } from "../../shared/control-recovery";

export const SANDBOX_SOCKET_EPERM_CODE = "SANDBOX_SOCKET_EPERM";
export const SANDBOX_SOCKET_EPERM_EXIT_CODE = 69;
export const SANDBOX_SOCKET_EPERM_NEXT_STEP = "Current process is sandboxed from local IPC; stop retrying ppilot and run outside sandbox.";

export class NativeControlError extends Error {
  readonly recovery?: ControlRecovery;
  requestId?: string;
  sessionId?: string;
  partialResult?: unknown;
  details?: Record<string, unknown>;
  retryable?: boolean;
  actionOutcome?: ControlRecovery["actionOutcome"];
  nextStep?: string;
  constructor(readonly code: string, message: string, recovery?: unknown, details?: Record<string, unknown>) {
    super(message); this.name = "NativeControlError"; this.recovery = parseControlRecovery(recovery); this.details = details;
  }
}

export function isSandboxSocketPermissionError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    const text = String(error || "");
    return /\bconnect\s+(?:EPERM|EACCES)\b/i.test(text) ||
      /\b(?:EPERM|EACCES)\b.*(?:127\.0\.0\.1|localhost|control\.sock|native-control|socket|ipc)/i.test(text);
  }
  const candidate = error as { code?: unknown; errnoCode?: unknown; syscall?: unknown; message?: unknown; cause?: unknown };
  if (candidate.code === SANDBOX_SOCKET_EPERM_CODE) return true;
  const errno = candidate.code === "EPERM" || candidate.code === "EACCES"
    ? candidate.code
    : candidate.errnoCode === "EPERM" || candidate.errnoCode === "EACCES"
      ? candidate.errnoCode
      : undefined;
  if (errno) return true;
  if (candidate.cause && isSandboxSocketPermissionError(candidate.cause)) return true;
  const message = typeof candidate.message === "string" ? candidate.message : "";
  return /\bconnect\s+(?:EPERM|EACCES)\b/i.test(message) ||
    /\b(?:EPERM|EACCES)\b.*(?:127\.0\.0\.1|localhost|control\.sock|native-control|socket|ipc)/i.test(message);
}

export function createSandboxSocketEpermError(cause: unknown, target?: string): NativeControlError {
  if (cause instanceof NativeControlError && cause.code === SANDBOX_SOCKET_EPERM_CODE) return cause;
  const detail = cause instanceof Error ? cause.message : String(cause || "");
  const suffix = target ? ` (${target})` : "";
  const message = detail
    ? `当前进程受限于沙箱本地 Socket 权限，无法连接 ProfilePilot IPC${suffix}：${detail}`
    : `当前进程受限于沙箱本地 Socket 权限，无法连接 ProfilePilot IPC${suffix}。`;
  const error = new NativeControlError(SANDBOX_SOCKET_EPERM_CODE, message, controlRecovery(SANDBOX_SOCKET_EPERM_CODE));
  error.retryable = false;
  error.actionOutcome = "not-executed";
  error.nextStep = SANDBOX_SOCKET_EPERM_NEXT_STEP;
  (error as Error & { cause?: unknown }).cause = cause;
  return error;
}

const legacyVisualTimeouts = new Set([
  "截图无响应，已停止等待。",
  "实时画面无响应，已停止等待。",
  "滚动已执行，但绘制尚未确认：截图无响应，已停止等待。 请先核查控制状态并读取结果，勿直接重放滚动。",
  "滚动已执行，但绘制尚未确认：实时画面无响应，已停止等待。 请先核查控制状态并读取结果，勿直接重放滚动。"
]);
export function nativeControlError(error: unknown): {
  code: string;
  message: string;
  exitCode: number;
  recovery: ControlRecovery;
  retryable?: boolean;
  actionOutcome?: ControlRecovery["actionOutcome"];
  nextStep?: string;
  requestId?: string;
  sessionId?: string;
  partialResult?: unknown;
  details?: Record<string, unknown>;
} {
  if (isSandboxSocketPermissionError(error)) {
    const wrapped = createSandboxSocketEpermError(error);
    const detail = error as Partial<NativeControlError> | undefined;
    return {
      code: SANDBOX_SOCKET_EPERM_CODE,
      message: wrapped.message,
      exitCode: SANDBOX_SOCKET_EPERM_EXIT_CODE,
      retryable: false,
      actionOutcome: "not-executed",
      nextStep: SANDBOX_SOCKET_EPERM_NEXT_STEP,
      recovery: controlRecovery(SANDBOX_SOCKET_EPERM_CODE),
      ...(detail?.requestId ? { requestId: detail.requestId } : {}),
      ...(detail?.sessionId ? { sessionId: detail.sessionId } : {})
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  const explicit = (error as { code?: unknown })?.code;
  const code = typeof explicit === "string" && (explicit.startsWith("NATIVE_") || explicit.startsWith("VAULT_") || explicit === "BROWSER_CLICK_INTERCEPTED" || explicit.startsWith("BROWSER_FORM_")) ? explicit
    // These bounded visual reads do not revoke ownership in the extension.
    // Match the complete legacy messages so real stop/takeover errors still win.
    : explicit === "BROWSER_INVALID_ARGUMENTS" || (error as Error)?.name === "ZodError" ? "NATIVE_INVALID_REQUEST"
    : legacyVisualTimeouts.has(message) ? "NATIVE_RENDER_UNAVAILABLE"
    // Older extension workers can still return Chrome's raw error text.
    : /Cannot access a chrome-extension:\/\/ URL of different extension/i.test(message) ? "NATIVE_EXTENSION_FRAME_CONFLICT"
    : /Another debugger is already attached|Debugger is occupied/i.test(message) ? "NATIVE_DEBUGGER_BUSY"
    : message === "子 frame 调试会话已失效，请重新观察。" ? "NATIVE_FRAME_SESSION_STALE"
    : /未知参数|未知浏览器方法|未知直接操作|需要.*参数|params 必须|JSON 语法/.test(message) ? "NATIVE_INVALID_REQUEST"
    : /(?:最新|最近|观察|携带).*version|version.*(?:过期|失效|不匹配)|重新观察|引用.*失效|页面.*变化/.test(message) ? "NATIVE_OBSERVATION_STALE"
    : /另一个任务|Profile.*占用|会话.*匹配|会话.*不存在|会话.*存在/.test(message) ? "NATIVE_SESSION_CONFLICT"
    : /接管|用户正在|已停止|交还/.test(message) ? "NATIVE_USER_IN_CONTROL"
    : /未运行|连接失败|未连接|断线|连接中断/.test(message) ? "NATIVE_DISCONNECTED"
    : /超时/.test(message) ? "NATIVE_TIMEOUT_UNCERTAIN"
    : /requestId/.test(message) ? "NATIVE_REQUEST_CONFLICT"
    : /无效|需要.*参数|未知参数|params|JSON|唯一 requestId/.test(message) ? "NATIVE_INVALID_REQUEST"
    : "NATIVE_BROWSER_ERROR";
  const detail = error as Partial<NativeControlError> | undefined;
  const recovery = parseControlRecovery(detail?.recovery) || controlRecovery(code,
    message.startsWith("滚动已执行") ? { actionOutcome: "completed" } : {});
  return { code, message, recovery,
    ...(detail?.details !== undefined ? { details: detail.details } : {}),
    ...(detail?.partialResult !== undefined ? { partialResult: detail.partialResult } : {}),
    ...(detail?.requestId ? { requestId: detail.requestId } : {}), ...(detail?.sessionId ? { sessionId: detail.sessionId } : {}),
    exitCode: ["NATIVE_USER_IN_CONTROL", "NATIVE_SESSION_CONFLICT", "NATIVE_FOCUS_LOCK_TIMEOUT", "NATIVE_OBSERVATION_STALE", "NATIVE_FRAME_SESSION_STALE", "NATIVE_TIMEOUT_UNCERTAIN", "NATIVE_COMMAND_TIMEOUT"].includes(code)
      ? 75
      : ["NATIVE_DISCONNECTED", "NATIVE_TCC_PERMISSION_DENIED"].includes(code)
        ? 69
        : [
            "NATIVE_INVALID_REQUEST",
            "NATIVE_STRICT_BACKGROUND_BLOCKED",
            "NATIVE_PROFILE_BINDING_PROTECTED",
            "VAULT_INVALID_ALIAS",
            "VAULT_INVALID_ARGUMENT",
            "VAULT_PLAINTEXT_ARGV_FORBIDDEN",
            "VAULT_UNSAFE_CONTROL_CHARACTER"
          ].includes(code)
          ? 64
          : 1 };
}

export function nativeFailurePayload(error: unknown) {
  const { message, exitCode: _exitCode, ...details } = nativeControlError(error);
  return { ok: false as const, ...details, error: message };
}
