/** Public, transport-independent recovery contract. Unknown execution is never
 * made retryable just because the transport can reconnect. */
export interface ControlRecovery {
  cause: string;
  stage: "validation" | "ownership" | "observation" | "execution" | "connection" | "installation";
  actionOutcome: "not-executed" | "completed" | "unknown" | "not-applicable";
  requiresUser: boolean;
  nextStep: "fix-input" | "reobserve" | "inspect-result" | "check-connection" | "repair-installation" | "wait-for-owner" | "return-control" | "check-readiness" | "run-outside-sandbox";
  instruction: string;
  automaticReplay: false;
}

export function controlRecovery(code: string, context: Partial<Pick<ControlRecovery, "stage" | "actionOutcome">> = {}): ControlRecovery {
  let result: Omit<ControlRecovery, "cause" | "automaticReplay">;
  if (code === "NATIVE_STRICT_BACKGROUND_BLOCKED") result = {
    stage: "validation", actionOutcome: "not-executed", requiresUser: false, nextStep: "fix-input",
    instruction: "服务端 --strict-background 护栏已拦截未授权的前台切焦或窗口激活请求。默认保持后台操作（如视口截图、claim --new-window）；确需短暂激活时请向用户说明影响并在授权后显式传入 --allow-activate。"
  };
  else if (code === "NATIVE_TCC_PERMISSION_DENIED") result = {
    stage: "connection", actionOutcome: "not-executed", requiresUser: true, nextStep: "check-readiness",
    instruction: "macOS TCC（完全磁盘访问权限）拒绝读取 Chrome DevToolsActivePort（EPERM/EACCES）。请按错误提示授予完全磁盘访问权限后重启终端/应用；普通已配对的 ppilot browser 扩展命令不受影响。"
  };
  else if (code === "SILENT_DISABLED") result = {
    stage: "validation", actionOutcome: "not-executed", requiresUser: true, nextStep: "check-readiness",
    instruction: "目标主机默认未开启后台静默终端与文件通道（silentEnabled: false）。需由目标主机本机管理员显式开启后，再用 silent-status 核验。"
  };
  else if (code === "SILENT_HOST_UPDATE_REQUIRED") result = {
    stage: "installation", actionOutcome: "not-executed", requiresUser: true, nextStep: "repair-installation",
    instruction: "目标主机 ClipRelay 版本尚未支持 /v1/silent 后台静默通道，请先升级目标主机 ClipRelay 后重试。"
  };
  else if (code === "SILENT_ELEVATED_USER_BLOCKED" || code === "SILENT_SYSTEM_FORBIDDEN") result = {
    stage: "validation", actionOutcome: "not-executed", requiresUser: true, nextStep: "check-readiness",
    instruction: "目标主机桌面处于提权/系统权限上下文，已被安全策略拦截（silentAllowElevatedUser 默认关闭，SYSTEM 永久禁止）。"
  };
  else if (code === "SILENT_EXEC_TIMEOUT") result = {
    stage: "execution", actionOutcome: "unknown", requiresUser: false, nextStep: "inspect-result",
    instruction: "远端命令执行超时，进程树已终止；请先核查远端文件或进程状态，不要盲目重放有副作用的命令。"
  };
  else if (code === "SILENT_CONFLICT") result = {
    stage: "validation", actionOutcome: "not-executed", requiresUser: false, nextStep: "reobserve",
    instruction: "目标文件摘要与 --base-sha256 不一致（详见 result.actualSha256），写入已中止且原文件未修改。请重新 file read 后合并再写入。"
  };
  else if (code === "SILENT_PATH_DENIED" || code === "SILENT_LINK_NOT_ALLOWED" || code === "SILENT_ACCESS_DENIED" || code === "SILENT_BAD_PATH" || code === "SILENT_ENV_BLOCKED") result = {
    stage: "validation", actionOutcome: "not-executed", requiresUser: false, nextStep: "fix-input",
    instruction: "目标路径、符号链接或环境变量被目标主机安全策略拒绝；请检查允许目录范围与参数后重试。"
  };
  else if (code === "SILENT_BUSY" || code === "SILENT_CAPACITY") result = {
    stage: "ownership", actionOutcome: "not-executed", requiresUser: false, nextStep: "wait-for-owner",
    instruction: "目标主机静默通道并发额度已满，请等待在途命令结束后重试。"
  };
  else if (code === "SILENT_UNAVAILABLE") result = {
    stage: "connection", actionOutcome: "not-executed", requiresUser: false, nextStep: "check-readiness",
    instruction: "目标主机当前不可达或静默工作进程不可用；请先运行 ppilot remote devices 与 silent-status 核查连通性。"
  };
  else if (code === "NATIVE_PROFILE_BINDING_PROTECTED") result = {
    stage: "validation", actionOutcome: "not-executed", requiresUser: true, nextStep: "check-connection",
    instruction: "已阻止新 Profile 静默覆盖已绑定的主 Profile；请先显式断开原绑定或确认替换，再重新配对。"
  };
  else if (/INVALID|VALIDATION|REQUEST_CONFLICT|BAD_REQUEST|AMBIGUOUS|ALREADY_REGISTERED|CONFIRMATION_REQUIRED|FORM_NOT_EDITABLE|FORM_READ_ONLY|FORM_DISABLED|FORM_OPTION_NOT_FOUND|FORM_AMBIGUOUS/.test(code)) result = {
    stage: "validation", actionOutcome: "not-executed", requiresUser: false, nextStep: "fix-input",
    instruction: "修正参数后重新调用；不要从失败结果中读取会话或元素引用。"
  };
  else if (code === "BROWSER_CLICK_INTERCEPTED" || code === "NATIVE_CLICK_INTERCEPTED") result = {
    stage: "observation", actionOutcome: "not-executed", requiresUser: false, nextStep: "reobserve",
    instruction: "目标元素被页面上的其他元素遮挡（详见 details.interceptingElement）；先关闭遮挡浮层或滚动页面后再重新观察并操作。"
  };
  else if (code === "DESKTOP_WINDOW_MISMATCH") result = {
    stage: "validation", actionOutcome: "not-executed", requiresUser: false, nextStep: "reobserve",
    instruction: "目标窗口身份校验未通过（详见 details），本次输入未发送。请重新运行 desktop windows / observe 确认目标窗口。"
  };
  else if (code === "NATIVE_FRAME_SESSION_STALE") result = {
    stage: "observation", actionOutcome: "unknown", requiresUser: false, nextStep: "reobserve",
    instruction: "子 frame 调试会话已失效。重新发现当前标签页的 frame 后重新观察并核查先前操作结果，选择新引用；不要重放输入，也不需要请求用户交还控制。"
  };
  else if (/OBSERVATION_STALE|STALE_REFERENCE|STALE_REF|PHONE_SESSION_STALE|PHONE_SESSION_ENDED|FRESH_OBSERVATION_REQUIRED|SCREENSHOT_REQUIRED|GPUI_STALE/.test(code)) result = {
    stage: "observation", actionOutcome: "not-executed", requiresUser: false, nextStep: "reobserve",
    instruction: "读取新的观察并重新确认目标，使用新 version/ref。原动作未执行，不要重复提交旧引用。"
  };
  else if (/ELEMENT_NOT_VISIBLE|ELEMENT_NOT_FOUND/.test(code)) result = {
    stage: "observation", actionOutcome: "not-executed", requiresUser: false, nextStep: "reobserve",
    instruction: "目标元素不可见或未找到，原动作未执行。请重新观察页面状态后再选择可见目标。"
  };
  else if (/USER_IN_CONTROL|USER_TAKEOVER|CONTROL_PAUSED|USER_STOPPED|GPUI_PAUSED/.test(code)) result = {
    stage: "ownership", actionOutcome: "unknown", requiresUser: true, nextStep: "return-control",
    instruction: "等待用户明确交还控制，再恢复并重新观察；先核查之前操作的结果。"
  };
  else if (code === "PHONE_SCREEN_LOCKED") result = {
    stage: "validation", actionOutcome: "not-executed", requiresUser: false, nextStep: "check-readiness",
    instruction: "手机当前锁屏。按已有授权使用 phone wake/unlock 或等待解锁，再读取状态和新 generation；锁屏暂停不等于用户主动接管，不重放先前输入。"
  };
  else if (/PHONE_CONNECTION_REQUIRED|PHONE_PAIRING_REQUIRED|PHONE_DEVICE_NOT_FOUND|LOCAL_APP_NOT_FOUND|WINDOW_NOT_FOUND|TARGET_NOT_FOUND|UNPAIRED/.test(code)) result = {
    stage: "connection", actionOutcome: "not-executed", requiresUser: false, nextStep: "check-connection",
    instruction: "运行目标 list/doctor/readiness 核查可用目标，按缺项执行连接或配对；连接后重新确认会话，不自动开始或恢复控制。"
  };
  else if (/SESSION_CONFLICT|SESSION_BUSY|TARGET_BUSY|SESSION_IN_USE|LEASE_CONFLICT|SESSION_ALREADY_BOUND|TARGET_OCCUPIED|OCCUPIED|CONTROL_BUSY|LOCAL_APP_BUSY/.test(code)) result = {
    stage: "ownership", actionOutcome: "not-executed", requiresUser: false, nextStep: "wait-for-owner",
    instruction: "读取 status 中的占用任务和暂停原因，等待原任务释放或明确交接；不要替换会话绕过占用。"
  };
  else if (code === "NATIVE_COMMAND_TIMEOUT") result = {
    stage: "observation", actionOutcome: "unknown", requiresUser: false, nextStep: "reobserve",
    instruction: "浏览器命令超时，原任务保留控制权，旧的排队操作已取消。先读取 status；若仍由原任务控制，重新观察并核查先前操作结果，无需 resume。不要重放输入或提交；若用户已接管则等待明确交还。"
  };
  else if (code === "NATIVE_DEBUGGER_RECOVERED") result = {
    stage: "observation", actionOutcome: "unknown", requiresUser: false, nextStep: "reobserve",
    instruction: "页面调试连接已自动恢复，任务仍持有控制权。重新观察页面核查先前操作的结果；不要重新提交或重放输入，也无需请求用户交还控制。"
  };
  else if (code === 'NATIVE_EXTENSION_UI_ACTIVE') result = {
    stage: 'validation', actionOutcome: 'not-executed', requiresUser: false, nextStep: 'check-readiness',
    instruction: '当前会话处于扩展界面模式。使用 extension-ui observe/click；先 disconnect 再继续普通网页操作。'
  };
  else if (/EXTENSION_FRAME_CONFLICT|FRAME_GUARD_UNAVAILABLE|DEBUGGER_BUSY|DEBUGGER_UNAVAILABLE|DEBUGGER_TARGET_UNAVAILABLE|DEBUGGER_RECOVERY_LIMIT/.test(code)) result = {
    stage: "connection", actionOutcome: "unknown", requiresUser: false, nextStep: "check-connection",
    instruction: "运行目标 doctor 并处理扩展框架或调试器冲突。技术故障不代表用户接管；连接修复后重新观察并核查结果。"
  };
  else if (/UPDATE_REQUIRED|RUNTIME_MISSING|HELPER_MISSING|PLATFORM_UNAVAILABLE|INSTALL/.test(code)) result = {
    stage: "installation", actionOutcome: "not-executed", requiresUser: false, nextStep: "repair-installation",
    instruction: "检查实际运行的 CLI、服务、扩展或原生驱动版本，按 doctor 的缺项修复，再验证目标连接。"
  };
  else if (code === "NATIVE_ASSERTION_FAILED") result = {
    stage: "observation", actionOutcome: "completed", requiresUser: false, nextStep: "inspect-result",
    instruction: "页面断言未通过；请查看 failures 中的具体断言原因与实际值。"
  };
  else if (code === "NATIVE_FOCUS_LOCK_TIMEOUT") result = {
    stage: "ownership", actionOutcome: "not-executed", requiresUser: false, nextStep: "wait-for-owner",
    instruction: "等待同 Profile 焦点互斥锁超时；另一并发会话正在执行短暂切焦操作，请稍后重试或改用 claim --new-window 隔离窗口。"
  };
  else if (/RENDER_UNAVAILABLE/.test(code)) result = {
    stage: "observation", actionOutcome: "unknown", requiresUser: false, nextStep: "reobserve",
    instruction: "检查 observation 中 DOM、截图和坐标各自的可用性；可继续读取文字，不使用旧截图，也不重放先前输入。"
  };
  else if (code === "SANDBOX_SOCKET_EPERM") result = {
    stage: "connection", actionOutcome: "not-executed", requiresUser: false, nextStep: "run-outside-sandbox",
    instruction: "Current process is sandboxed from local IPC; stop retrying ppilot and run outside sandbox."
  };
  else if (/DISCONNECTED|CONNECT_FAILED|APP_NOT_RUNNING|SERVICE_UNAVAILABLE|MANAGEMENT_UNAVAILABLE|CONNECTION_UNAVAILABLE|DEBUGGER_DETACHED/.test(code)) result = {
    stage: "connection", actionOutcome: "unknown", requiresUser: false, nextStep: "check-connection",
    instruction: "先检查目标连接和会话状态；恢复连接不会自动恢复控制。重新观察并核查已发送操作的结果。"
  };
  else if (code === "PHONE_USER_PERMISSION_REQUIRED") result = {
    stage: "validation", actionOutcome: "not-executed", requiresUser: true, nextStep: "check-readiness",
    instruction: "读取 phone readiness 的缺项，请用户在手机上允许顶部胶囊或通知权限；授权完成后重新检查，不从失败的 start 结果构造动作。"
  };
  else if (/NOT_READY|PERMISSION/.test(code)) result = {
    stage: "validation", actionOutcome: "not-executed", requiresUser: false, nextStep: "check-readiness",
    instruction: "读取目标 readiness/doctor 的缺项和下一步，不从失败的 start 返回值继续构造 action。"
  };
  else result = {
    stage: "execution", actionOutcome: "unknown", requiresUser: false, nextStep: "inspect-result",
    instruction: "执行结果尚不确定；读取当前状态和页面结果后再决定下一步，不能直接重放输入或提交。"
  };
  return { cause: code, ...result, ...context, automaticReplay: false };
}

/** Accept only our small public schema across the local transport. */
export function parseControlRecovery(value: unknown): ControlRecovery | undefined {
  if (!value || typeof value !== "object") return;
  const v = value as ControlRecovery;
  if (typeof v.cause !== "string" || !/^[A-Z][A-Z0-9_]{1,100}$/.test(v.cause) ||
      !["validation", "ownership", "observation", "execution", "connection", "installation"].includes(v.stage) ||
      !["not-executed", "completed", "unknown", "not-applicable"].includes(v.actionOutcome) ||
      typeof v.requiresUser !== "boolean" || v.automaticReplay !== false ||
      !["fix-input", "reobserve", "inspect-result", "check-connection", "repair-installation", "wait-for-owner", "return-control", "check-readiness", "run-outside-sandbox"].includes(v.nextStep) ||
      typeof v.instruction !== "string") return;
  return { cause: v.cause, stage: v.stage, actionOutcome: v.actionOutcome, requiresUser: v.requiresUser,
    nextStep: v.nextStep, instruction: v.instruction.slice(0, 1000), automaticReplay: false };
}
