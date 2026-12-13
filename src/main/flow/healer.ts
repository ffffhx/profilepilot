import type { FlowIRv1, FlowLocator, FlowRoute, FlowStep } from "./schema";
import { scoreLocatorCandidates, type FlowObservation, type ObservationElement } from "./locator";
import type { CanaryPatch, FlowStore } from "./store";

export type FlowHealMode = "off" | "read-only";

export interface BusinessErrorDetection {
  detected: boolean;
  bannerText?: string;
  matchedPattern?: string;
}

export interface HealResolverInput {
  stepId: string;
  route: FlowRoute;
  intent: string;
  originalLocator: FlowLocator;
  /** Strictly untrusted observation snapshot narrowed to elements + url/title */
  untrustedObservation: {
    version: string;
    url?: string;
    title?: string;
    elements: ObservationElement[];
  };
}

export interface HealResolverSuggestion {
  ref: string;
  proposedLocator?: FlowLocator;
  reason?: string;
}

export type HealResolver = (input: HealResolverInput) => Promise<HealResolverSuggestion | null> | HealResolverSuggestion | null;

export interface HealAttemptContext {
  flow: FlowIRv1;
  step: FlowStep;
  observation: FlowObservation;
  healMode: FlowHealMode;
  healedStepsSoFar: number;
  stepRetryCount: number;
  failureCode: string;
  resolver?: HealResolver;
}

export type HealAttemptResult =
  | {
      healed: true;
      ref: string;
      version: string;
      proposedLocator: FlowLocator;
      reason: string;
      element: ObservationElement;
    }
  | {
      healed: false;
      code:
        | "FLOW_HEAL_DISABLED"
        | "FLOW_HEAL_NOT_ELIGIBLE"
        | "FLOW_HEAL_BUDGET_EXCEEDED"
        | "FLOW_BUSINESS_ERROR_NO_HEAL"
        | "FLOW_HEAL_UNSAFE_TARGET"
        | "FLOW_HEAL_NO_CANDIDATE";
      message: string;
      bannerText?: string;
    };

const BUSINESS_ERROR_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "insufficient_balance", regex: /(?:余额不足|额度不足|insufficient\s+(?:funds|balance|credits))/i },
  { name: "permission_denied", regex: /(?:权限不足|无权访问|没有权限|access\s+denied|forbidden|403\s+forbidden|unauthorized)/i },
  { name: "session_expired", regex: /(?:登录已过期|会话已过期|请重新登录|session\s+expired|login\s+expired|token\s+expired)/i },
  { name: "auth_error", regex: /(?:密码错误|验证码错误|验证码已过期|账号被锁定|invalid\s+(?:credentials|password|otp|code)|account\s+locked)/i },
  { name: "rate_limit", regex: /(?:请求过于频繁|操作过于频繁|系统繁忙|服务暂不可用|too\s+many\s+requests|rate\s+limit|service\s+unavailable|503\s+service)/i },
  { name: "business_failure", regex: /(?:订单已失效|库存不足|提交失败|导出失败|账单不存在|payment\s+failed|out\s+of\s+stock)/i }
];

const DESTRUCTIVE_TARGET_RE =
  /(?:delete|remove|destroy|pay\s+now|checkout|purchase|transfer|wire|confirm\s+order|approve|reject|submit\s+order|删除|永久删除|销毁|付款|立即支付|确认支付|转账|下单|提交订单|审批通过)/i;

const HEALABLE_FAILURE_CODES = new Set(["FLOW_LOCATOR_NOT_FOUND", "FLOW_LOCATOR_AMBIGUOUS"]);

/**
 * Distinguish genuine business/auth/system error banners from UI locator drift.
 * Business errors must NEVER trigger UI self-healing.
 */
export function detectBusinessErrorBanner(observation: FlowObservation): BusinessErrorDetection {
  const alertTexts: string[] = [];
  if (Array.isArray(observation.alerts)) {
    for (const a of observation.alerts) {
      if (typeof a === "string" && a.trim()) alertTexts.push(a.trim());
    }
  }
  for (const el of observation.elements || []) {
    const role = (el.role || "").toLowerCase();
    const isAlertLike =
      role === "alert" ||
      role === "status" ||
      role === "alertdialog" ||
      el.semantics?.isError === true ||
      el.semantics?.isAlert === true ||
      Boolean(el.attributes?.["data-testid"] && /error|alert|banner|toast/i.test(el.attributes["data-testid"]));
    if (isAlertLike) {
      const txt = el.text || el.name || el.title || el.label || "";
      if (txt.trim()) alertTexts.push(txt.trim());
    }
  }
  if (typeof observation.text === "string" && observation.text.trim()) {
    alertTexts.push(observation.text.trim());
  }

  for (const text of alertTexts) {
    for (const rule of BUSINESS_ERROR_PATTERNS) {
      if (rule.regex.test(text)) {
        return {
          detected: true,
          bannerText: text.slice(0, 200),
          matchedPattern: rule.name
        };
      }
    }
  }
  return { detected: false };
}

function isDestructiveElement(el: ObservationElement): boolean {
  if (el.semantics?.isDestructive === true || el.semantics?.isPayment === true) return true;
  const text = [el.name, el.title, el.text, el.label, el.description, el.attributes?.["aria-label"], el.attributes?.["data-testid"]]
    .filter(Boolean)
    .join(" ");
  return DESTRUCTIVE_TARGET_RE.test(text);
}

function buildProposedLocator(route: FlowRoute, original: FlowLocator, el: ObservationElement): FlowLocator {
  if (route === "browser") {
    const attrs: Record<string, string> = {};
    for (const key of ["data-testid", "data-test", "aria-label", "name", "type"]) {
      if (el.attributes?.[key]) attrs[key] = el.attributes[key];
    }
    return {
      browser: {
        ...(el.role || original.browser?.role ? { role: el.role || original.browser?.role } : {}),
        ...(el.name || el.label || el.text ? { name: (el.name || el.label || el.text)!.trim() } : {}),
        ...(Object.keys(attrs).length ? { attributes: attrs } : {}),
        ...(el.semantics && Object.keys(el.semantics).length ? { semantics: { ...el.semantics } } : {}),
        ...(el.frameOrigin || original.browser?.frameOrigin ? { frameOrigin: el.frameOrigin || original.browser?.frameOrigin } : {}),
        ...(el.nearText ? { nearText: el.nearText } : {})
      }
    };
  }
  if (route === "desktop") {
    return {
      desktop: {
        ...(el.processName || original.desktop?.processName ? { processName: el.processName || original.desktop?.processName } : {}),
        ...(original.desktop?.windowTitleRegex ? { windowTitleRegex: original.desktop.windowTitleRegex } : {}),
        ...(el.automationId ? { automationId: el.automationId } : {}),
        ...(el.role || original.desktop?.role ? { role: el.role || original.desktop?.role } : {}),
        ...(el.subrole ? { subrole: el.subrole } : {}),
        ...(el.title ? { title: el.title } : {}),
        ...(el.name ? { name: el.name } : {})
      }
    };
  }
  return {
    phone: {
      ...(el.resourceId ? { resourceId: el.resourceId } : {}),
      ...(el.text ? { text: el.text } : {}),
      ...(el.description ? { description: el.description } : {}),
      ...(el.label ? { label: el.label } : {}),
      ...(el.className || original.phone?.className ? { className: el.className || original.phone?.className } : {}),
      ...(el.packageName || original.phone?.packageName ? { packageName: el.packageName || original.phone?.packageName } : {})
    }
  };
}

function tokenizeIntent(text: string): string[] {
  const clean = text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, " ");
  const rawTokens = clean.split(/\s+/).filter(Boolean);
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length >= 2) tokens.push(tok);
    // Also split CJK chunks into 2-char bigrams for better Chinese fuzzy matching
    if (/[\p{Script=Han}]{3,}/u.test(tok)) {
      for (let i = 0; i < tok.length - 1; i++) {
        tokens.push(tok.slice(i, i + 2));
      }
    }
  }
  return Array.from(new Set(tokens));
}

function heuristicFallbackMatch(
  step: FlowStep,
  observation: FlowObservation
): { element: ObservationElement; score: number; reason: string } | null {
  if (!step.locator) return null;
  const route = step.route;

  // First try relaxed multi-anchor scoring (e.g. role + semantics + partial name match)
  const baseScores = scoreLocatorCandidates(route, step.locator, observation);
  const intentTokens = tokenizeIntent(
    [
      step.intent,
      step.locator.browser?.name,
      step.locator.desktop?.title,
      step.locator.desktop?.name,
      step.locator.phone?.text,
      step.locator.phone?.label
    ]
      .filter(Boolean)
      .join(" ")
  );

  const scored: Array<{ element: ObservationElement; score: number; matchedAnchors: string[] }> = [];
  for (const el of observation.elements || []) {
    if (!el.ref || el.visible === false || el.disabled === true) continue;
    const baseEntry = baseScores.find(b => b.ref === el.ref);
    let score = baseEntry ? baseEntry.score * 0.7 : 0;
    const anchors = baseEntry ? [...baseEntry.matchedAnchors] : [];

    // Role compatibility bonus/penalty
    const expectedRole =
      route === "browser"
        ? step.locator.browser?.role
        : route === "desktop"
          ? step.locator.desktop?.role
          : step.locator.phone?.className;
    if (expectedRole) {
      const actualRole = route === "phone" ? el.className : el.role;
      if (actualRole && actualRole.toLowerCase() === expectedRole.toLowerCase()) {
        score += 0.2;
        anchors.push(`role:${expectedRole}`);
      } else if (actualRole) {
        score -= 0.15;
      }
    }

    // Semantic / intent token overlap
    const elText = [el.name, el.title, el.text, el.label, el.description, el.attributes?.["aria-label"], el.attributes?.["data-testid"]]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (elText && intentTokens.length > 0) {
      const hits = intentTokens.filter(tok => elText.includes(tok)).length;
      if (hits > 0) {
        const overlapRatio = Math.min(1, hits / Math.min(intentTokens.length, 4));
        score += 0.35 * overlapRatio;
        anchors.push(`intentTokens:${hits}`);
      }
    }

    if (score > 0) {
      scored.push({ element: el, score: Number(Math.min(1, score).toFixed(4)), matchedAnchors: anchors });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  if (scored.length === 0) return null;
  const top1 = scored[0];
  const top2 = scored[1];
  const margin = top2 ? top1.score - top2.score : 1;

  // Strict uniqueness even during bounded healing: never guess between close candidates
  if (top1.score >= 0.55 && margin >= 0.15) {
    return {
      element: top1.element,
      score: top1.score,
      reason: `启发式受控重定位命中 ${top1.element.ref}（score=${top1.score}, margin=${margin.toFixed(2)}, anchors=${top1.matchedAnchors.join(",")}）`
    };
  }
  return null;
}

/**
 * Bounded, read-only local self-healing for a single step locator drift.
 */
export async function attemptBoundedStepHeal(ctx: HealAttemptContext): Promise<HealAttemptResult> {
  if (ctx.healMode !== "read-only") {
    return {
      healed: false,
      code: "FLOW_HEAL_DISABLED",
      message: "未开启 --heal read-only，不触发自愈。"
    };
  }

  if (ctx.step.effect === "irreversible_critical" || ctx.step.healPolicy === "never") {
    return {
      healed: false,
      code: "FLOW_HEAL_NOT_ELIGIBLE",
      message: `步骤 "${ctx.step.id}" (effect=${ctx.step.effect}, healPolicy=${ctx.step.healPolicy}) 禁止自动自愈。`
    };
  }

  if (!HEALABLE_FAILURE_CODES.has(ctx.failureCode)) {
    return {
      healed: false,
      code: "FLOW_HEAL_NOT_ELIGIBLE",
      message: `错误类型 "${ctx.failureCode}" 不属于可自愈的定位漂移，禁止触发自愈。`
    };
  }

  if (ctx.healedStepsSoFar >= ctx.flow.healBudget.maxStepsPerRun) {
    return {
      healed: false,
      code: "FLOW_HEAL_BUDGET_EXCEEDED",
      message: `本次运行自愈步骤已达预算上限（${ctx.flow.healBudget.maxStepsPerRun}），触发熔断。`
    };
  }

  if (ctx.stepRetryCount >= ctx.flow.healBudget.maxRetriesPerStep) {
    return {
      healed: false,
      code: "FLOW_HEAL_BUDGET_EXCEEDED",
      message: `步骤 "${ctx.step.id}" 自愈尝试次数已达上限（${ctx.flow.healBudget.maxRetriesPerStep}）。`
    };
  }

  if (!ctx.step.locator || !ctx.observation?.version) {
    return {
      healed: false,
      code: "FLOW_HEAL_NOT_ELIGIBLE",
      message: "缺少原始 locator 或新鲜 observation.version，无法自愈。"
    };
  }

  // Distinguish UI locator drift vs business/auth/system error banner
  const businessError = detectBusinessErrorBanner(ctx.observation);
  if (businessError.detected) {
    return {
      healed: false,
      code: "FLOW_BUSINESS_ERROR_NO_HEAL",
      message: `检测到业务/权限/系统错误横幅（${businessError.matchedPattern}），拒绝盲目 UI 自愈。`,
      bannerText: businessError.bannerText
    };
  }

  // 1) Try injected resolver (LLM/VLM or custom callback) with narrowed untrusted context
  let chosenElement: ObservationElement | undefined;
  let proposedLocator: FlowLocator | undefined;
  let healReason = "";

  if (ctx.resolver) {
    const suggestion = await ctx.resolver({
      stepId: ctx.step.id,
      route: ctx.step.route,
      intent: ctx.step.intent,
      originalLocator: ctx.step.locator,
      untrustedObservation: {
        version: ctx.observation.version,
        url: ctx.observation.url,
        title: ctx.observation.title,
        elements: ctx.observation.elements
      }
    });
    if (suggestion && suggestion.ref) {
      const found = ctx.observation.elements.find(el => el.ref === suggestion.ref);
      if (found) {
        chosenElement = found;
        proposedLocator = suggestion.proposedLocator || buildProposedLocator(ctx.step.route, ctx.step.locator, found);
        healReason = suggestion.reason || `受控自愈解析器重定位到 ${found.ref}`;
      }
    }
  }

  // 2) Fallback deterministic heuristic matching when no external resolver was provided
  if (!chosenElement && !ctx.resolver) {
    const fallback = heuristicFallbackMatch(ctx.step, ctx.observation);
    if (fallback) {
      chosenElement = fallback.element;
      proposedLocator = buildProposedLocator(ctx.step.route, ctx.step.locator, fallback.element);
      healReason = fallback.reason;
    }
  }

  if (!chosenElement || !proposedLocator) {
    return {
      healed: false,
      code: "FLOW_HEAL_NO_CANDIDATE",
      message: `步骤 "${ctx.step.id}" 未能找到唯一可靠的可自愈候选元素。`
    };
  }

  // Prompt-injection / safety defense: never allow a non-irreversible step's healer to redirect to a destructive element
  if (isDestructiveElement(chosenElement)) {
    return {
      healed: false,
      code: "FLOW_HEAL_UNSAFE_TARGET",
      message: `自愈候选 ${chosenElement.ref} 命中危险/不可逆操作特征，安全闸门已拦截。`
    };
  }

  return {
    healed: true,
    ref: chosenElement.ref,
    version: ctx.observation.version,
    proposedLocator,
    reason: healReason,
    element: chosenElement
  };
}

export function createCanaryPatchFromHeal(
  store: FlowStore,
  flow: FlowIRv1,
  step: FlowStep,
  proposedLocator: FlowLocator,
  reason: string
): CanaryPatch {
  return store.addCanaryPatch({
    flowName: flow.name,
    baseRevision: flow.revision,
    stepId: step.id,
    originalLocator: step.locator,
    proposedLocator,
    reason
  });
}
