import type { FlowHealTier, FlowIRv1, FlowLocator, FlowRoute, FlowStep } from "./schema";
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
  confidence?: number;
}

export type HealResolver = (
  input: HealResolverInput
) => Promise<HealResolverSuggestion | null> | HealResolverSuggestion | null;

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
      tier: FlowHealTier;
      confidence: number;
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
  {
    name: "rate_limit",
    regex: /(?:请求过于频繁|操作过于频繁|系统繁忙|服务暂不可用|too\s+many\s+requests|rate\s+limit|service\s+unavailable|503\s+service)/i
  },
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

function buildBrowserLikeSubLocator(
  original: FlowLocator["browser"],
  el: ObservationElement
): NonNullable<FlowLocator["browser"]> {
  const attrs: Record<string, string> = {};
  for (const key of ["data-testid", "data-test", "data-qa", "aria-label", "name", "type", "id"]) {
    if (el.attributes?.[key]) attrs[key] = el.attributes[key];
  }
  const testid = el.attributes?.["data-testid"] || el.attributes?.["data-test"] || el.attributes?.["data-qa"];
  return {
    ...(el.role || original?.role ? { role: el.role || original?.role } : {}),
    ...(el.name || el.label || el.text ? { name: (el.name || el.label || el.text)!.trim() } : {}),
    ...(testid ? { testid } : {}),
    ...(Object.keys(attrs).length ? { attributes: attrs } : {}),
    ...(el.semantics && Object.keys(el.semantics).length ? { semantics: { ...el.semantics } } : {}),
    ...(el.frameOrigin || original?.frameOrigin ? { frameOrigin: el.frameOrigin || original?.frameOrigin } : {}),
    ...(el.nearText ? { nearText: el.nearText } : {}),
    ...(el.pathHints?.length ? { pathHints: [...el.pathHints] } : {})
  };
}

export function buildProposedLocator(route: FlowRoute, original: FlowLocator, el: ObservationElement): FlowLocator {
  if (route === "browser") {
    return { browser: buildBrowserLikeSubLocator(original.browser, el) };
  }
  if (route === "electron") {
    const base = buildBrowserLikeSubLocator(original.electron, el);
    return {
      electron: {
        ...base,
        ...(original.electron?.appId ? { appId: original.electron.appId } : {}),
        ...(original.electron?.cdpPort ? { cdpPort: original.electron.cdpPort } : {})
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
        ...(el.name ? { name: el.name } : {}),
        ...(el.text ? { text: el.text } : {}),
        ...(el.nearText ? { nearText: el.nearText } : {}),
        ...(el.pathHints?.length ? { pathHints: [...el.pathHints] } : {})
      }
    };
  }
  if (route === "gpui") {
    return {
      gpui: {
        ...(original.gpui?.targetId ? { targetId: original.gpui.targetId } : {}),
        ...(el.elementId || el.ref ? { elementId: el.elementId || el.ref } : {}),
        ...(el.role || original.gpui?.role ? { role: el.role || original.gpui?.role } : {}),
        ...(el.name ? { name: el.name } : {}),
        ...(el.text ? { text: el.text } : {}),
        ...(el.label ? { label: el.label } : {}),
        ...(el.nearText ? { nearText: el.nearText } : {}),
        ...(el.pathHints?.length ? { pathHints: [...el.pathHints] } : {})
      }
    };
  }
  if (route === "remote") {
    const orig = original.remote;
    if (orig?.browser || orig?.targetKind === "browser") {
      return {
        remote: {
          ...(orig?.targetKind ? { targetKind: orig.targetKind } : { targetKind: "browser" }),
          ...(orig?.browserId ? { browserId: orig.browserId } : {}),
          browser: buildBrowserLikeSubLocator(orig?.browser, el)
        }
      };
    }
    if (orig?.desktop || orig?.targetKind === "window") {
      return {
        remote: {
          ...(orig?.targetKind ? { targetKind: orig.targetKind } : { targetKind: "window" }),
          ...(orig?.windowId ? { windowId: orig.windowId } : {}),
          desktop: {
            ...(el.automationId ? { automationId: el.automationId } : {}),
            ...(el.role || orig?.desktop?.role ? { role: el.role || orig?.desktop?.role } : {}),
            ...(el.title ? { title: el.title } : {}),
            ...(el.name ? { name: el.name } : {}),
            ...(el.text ? { text: el.text } : {}),
            ...(el.nearText ? { nearText: el.nearText } : {})
          }
        }
      };
    }
    const attrs: Record<string, string> = {};
    for (const key of ["data-testid", "data-test", "aria-label", "name", "id"]) {
      if (el.attributes?.[key]) attrs[key] = el.attributes[key];
    }
    return {
      remote: {
        ...(orig?.browserId ? { browserId: orig.browserId } : {}),
        ...(orig?.windowId ? { windowId: orig.windowId } : {}),
        ...(el.automationId ? { automationId: el.automationId } : {}),
        ...(el.role || orig?.role ? { role: el.role || orig?.role } : {}),
        ...(el.name ? { name: el.name } : {}),
        ...(el.title ? { title: el.title } : {}),
        ...(el.text ? { text: el.text } : {}),
        ...(Object.keys(attrs).length ? { attributes: attrs } : {}),
        ...(el.nearText ? { nearText: el.nearText } : {})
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
      ...(el.packageName || original.phone?.packageName ? { packageName: el.packageName || original.phone?.packageName } : {}),
      ...(el.nearText ? { nearText: el.nearText } : {})
    }
  };
}

function normalizeStr(value?: string): string {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function tokenizeIntent(text: string): string[] {
  const clean = text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, " ");
  const rawTokens = clean.split(/\s+/).filter(Boolean);
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length >= 2) tokens.push(tok);
    // Split CJK chunks into 2-char bigrams for fuzzy Chinese matching
    if (/[\p{Script=Han}]{2,}/u.test(tok)) {
      const hanChars = tok.match(/[\p{Script=Han}]+/gu) || [];
      for (const chunk of hanChars) {
        for (let i = 0; i < chunk.length - 1; i++) {
          tokens.push(chunk.slice(i, i + 2));
        }
      }
    }
  }
  return Array.from(new Set(tokens));
}

function tokenOverlapScore(expectedTokens: string[], actualText: string): number {
  if (!expectedTokens.length || !actualText) return 0;
  const norm = actualText.toLowerCase();
  const hits = expectedTokens.filter(tok => norm.includes(tok)).length;
  if (hits === 0) return 0;
  return Math.min(1, hits / Math.min(expectedTokens.length, 4));
}

function identifierSimilarity(expected: string, actual: string): number {
  const e = normalizeStr(expected);
  const a = normalizeStr(actual);
  if (!e || !a) return 0;
  if (e === a) return 1.0;
  if (a.includes(e) || e.includes(a)) {
    const ratio = Math.min(e.length, a.length) / Math.max(e.length, a.length);
    return 0.72 + 0.24 * ratio;
  }
  const eParts = e.split(/[-_.:/#\s]+/).filter(p => p.length >= 2);
  const aParts = new Set(a.split(/[-_.:/#\s]+/).filter(p => p.length >= 2));
  if (!eParts.length || !aParts.size) return 0;
  const hits = eParts.filter(p => aParts.has(p)).length;
  return hits > 0 ? 0.8 * (hits / Math.max(eParts.length, aParts.size)) : 0;
}

interface TierCandidate {
  element: ObservationElement;
  score: number;
  anchors: string[];
}

function pickUniqueWinner(
  scored: TierCandidate[],
  minScore: number,
  minMargin = 0.15
): { winner: TierCandidate; margin: number } | null {
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score || b.anchors.length - a.anchors.length);
  const top1 = scored[0];
  const top2 = scored[1];
  const margin = top2 ? Number((top1.score - top2.score).toFixed(4)) : 1.0;
  if (top1.score >= minScore && margin >= minMargin) {
    return { winner: top1, margin };
  }
  return null;
}

function extractRouteRoleAndNames(step: FlowStep): {
  expectedRole?: string;
  namePattern?: string;
  expectedNames: string[];
  expectedSemantics?: Record<string, string | number | boolean>;
  expectedIds: string[];
  expectedNearTexts: string[];
  expectedPathHints: string[];
} {
  const loc = step.locator || {};
  const b = loc.browser || loc.electron || loc.remote?.browser;
  const d = loc.desktop || loc.remote?.desktop;
  const p = loc.phone;
  const g = loc.gpui;
  const r = loc.remote;

  const expectedRole =
    step.route === "phone"
      ? p?.className
      : step.route === "desktop"
        ? d?.role
        : step.route === "gpui"
          ? g?.role
          : step.route === "remote"
            ? r?.role || b?.role || d?.role
            : b?.role;

  const expectedNames = [
    b?.name,
    b?.attributes?.["aria-label"],
    d?.title,
    d?.name,
    d?.text,
    p?.text,
    p?.label,
    p?.description,
    g?.name,
    g?.text,
    g?.label,
    r?.name,
    r?.title,
    r?.text
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);

  const expectedIds = [
    b?.testid,
    b?.attributes?.["data-testid"],
    b?.attributes?.["data-test"],
    b?.attributes?.["data-qa"],
    b?.attributes?.id,
    b?.attributes?.name,
    b?.cssHint,
    d?.automationId,
    p?.resourceId,
    g?.elementId,
    r?.automationId,
    r?.attributes?.["data-testid"],
    r?.attributes?.id,
    r?.cssHint
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);

  const expectedNearTexts = [
    b?.nearText,
    b?.anchorText,
    d?.nearText,
    p?.nearText,
    g?.nearText,
    r?.nearText
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);

  const expectedPathHints = [
    ...(b?.pathHints || []),
    ...(d?.pathHints || []),
    ...(g?.pathHints || [])
  ];

  return {
    expectedRole,
    namePattern: b?.namePattern,
    expectedNames,
    expectedSemantics: b?.semantics,
    expectedIds,
    expectedNearTexts,
    expectedPathHints
  };
}

function fourTierFallbackHeal(
  step: FlowStep,
  observation: FlowObservation
): { element: ObservationElement; tier: FlowHealTier; confidence: number; reason: string } | null {
  if (!step.locator) return null;
  const candidates = (observation.elements || []).filter(el => el.ref && el.visible !== false && el.disabled !== true);
  if (candidates.length === 0) return null;

  const baseScores = new Map(scoreLocatorCandidates(step.route, step.locator, observation).map(c => [c.ref, c]));
  const meta = extractRouteRoleAndNames(step);
  const nameAndIntentTokens = tokenizeIntent([step.intent, ...meta.expectedNames].join(" "));

  // Tier 1: role_name — Semantic role + relaxed name / namePattern / intent / semantics similarity
  if (meta.expectedRole) {
    const tier1Scored: TierCandidate[] = [];
    for (const el of candidates) {
      const actualRole = step.route === "phone" ? el.className : el.role;
      if (!actualRole || normalizeStr(actualRole) !== normalizeStr(meta.expectedRole)) continue;

      const anchors: string[] = [`role:${meta.expectedRole}`];
      const base = baseScores.get(el.ref);
      let score = 0.35;

      const elNameText = [el.name, el.title, el.label, el.text, el.attributes?.["aria-label"]].filter(Boolean).join(" ");
      let nameSignal = 0;

      if (meta.namePattern && elNameText) {
        try {
          if (new RegExp(meta.namePattern, "i").test(elNameText)) {
            nameSignal = Math.max(nameSignal, 0.9);
            anchors.push(`namePattern`);
          }
        } catch {
          // ignore
        }
      }
      for (const expName of meta.expectedNames) {
        const normExp = normalizeStr(expName);
        const normAct = normalizeStr(elNameText);
        if (normAct && normExp) {
          if (normAct === normExp) nameSignal = Math.max(nameSignal, 1.0);
          else if (normAct.includes(normExp) || normExp.includes(normAct)) nameSignal = Math.max(nameSignal, 0.8);
        }
      }
      const intentOverlap = tokenOverlapScore(nameAndIntentTokens, elNameText);
      if (intentOverlap > 0) {
        nameSignal = Math.max(nameSignal, intentOverlap * 0.9);
        anchors.push(`name/intent:${intentOverlap.toFixed(2)}`);
      }
      score += 0.45 * nameSignal;

      // Semantic flags bonus (e.g. isDownload, isSubmit)
      let semHits = 0;
      if (meta.expectedSemantics && el.semantics) {
        for (const [k, v] of Object.entries(meta.expectedSemantics)) {
          if (el.semantics[k] === v) semHits += 1;
        }
        if (semHits > 0) {
          score += 0.18;
          anchors.push(`semantics:${semHits}`);
        }
      }

      if (base && base.score > 0) {
        score = Math.min(0.98, Math.max(score, score + base.score * 0.12));
      }

      if (nameSignal > 0 || semHits > 0) {
        tier1Scored.push({ element: el, score: Number(Math.min(0.98, score).toFixed(4)), anchors });
      }
    }
    const picked = pickUniqueWinner(tier1Scored, 0.62, 0.15);
    if (picked) {
      return {
        element: picked.winner.element,
        tier: "role_name",
        confidence: picked.winner.score,
        reason: `Tier1[role_name] 命中 ${picked.winner.element.ref}（confidence=${picked.winner.score}, margin=${picked.margin.toFixed(2)}, anchors=${picked.winner.anchors.join(",")}）`
      };
    }
  }

  // Tier 2: aria_text — aria-label / label / visible text / description / CJK bigram overlap (role-agnostic)
  {
    const tier2Scored: TierCandidate[] = [];
    for (const el of candidates) {
      const ariaAndText = [el.attributes?.["aria-label"], el.label, el.text, el.description, el.name, el.title]
        .filter(Boolean)
        .join(" ");
      if (!ariaAndText.trim()) continue;
      const anchors: string[] = [];
      let bestDirect = 0;
      for (const expName of meta.expectedNames) {
        const e = normalizeStr(expName);
        const a = normalizeStr(ariaAndText);
        if (!e || !a) continue;
        if (a === e) {
          bestDirect = 1.0;
          anchors.push("aria/text:exact");
        } else if (a.includes(e) || e.includes(a)) {
          const ratio = Math.min(e.length, a.length) / Math.max(e.length, a.length);
          bestDirect = Math.max(bestDirect, 0.65 + 0.3 * ratio);
          anchors.push("aria/text:substr");
        }
      }
      const overlap = tokenOverlapScore(nameAndIntentTokens, ariaAndText);
      if (overlap > 0) anchors.push(`tokens:${overlap.toFixed(2)}`);
      const score = Number(Math.min(0.94, Math.max(bestDirect * 0.92, overlap * 0.85)).toFixed(4));
      if (score > 0) {
        tier2Scored.push({ element: el, score, anchors });
      }
    }
    const picked = pickUniqueWinner(tier2Scored, 0.6, 0.15);
    if (picked) {
      return {
        element: picked.winner.element,
        tier: "aria_text",
        confidence: picked.winner.score,
        reason: `Tier2[aria_text] 命中 ${picked.winner.element.ref}（confidence=${picked.winner.score}, margin=${picked.margin.toFixed(2)}, anchors=${picked.winner.anchors.join(",")}）`
      };
    }
  }

  // Tier 3: testid_css — Stable data-testid / data-test / data-qa / id / name / cssHint / automationId / resourceId / elementId
  if (meta.expectedIds.length > 0) {
    const tier3Scored: TierCandidate[] = [];
    for (const el of candidates) {
      const actualIds = [
        el.attributes?.["data-testid"],
        el.attributes?.["data-test"],
        el.attributes?.["data-qa"],
        el.attributes?.id,
        el.attributes?.name,
        el.attributes?.class,
        el.automationId,
        el.resourceId,
        el.elementId
      ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
      if (actualIds.length === 0) continue;

      let bestSim = 0;
      const anchors: string[] = [];
      for (const expId of meta.expectedIds) {
        // Strip leading CSS sigils (# / .) when comparing
        const cleanExp = expId.replace(/^[#.]+/, "");
        for (const actId of actualIds) {
          const sim = identifierSimilarity(cleanExp, actId);
          if (sim > bestSim) {
            bestSim = sim;
            anchors.push(`id:${actId}`);
          }
        }
      }
      if (bestSim > 0) {
        const confidence = Number(Math.min(0.95, bestSim * 0.94).toFixed(4));
        tier3Scored.push({ element: el, score: confidence, anchors: Array.from(new Set(anchors)) });
      }
    }
    const picked = pickUniqueWinner(tier3Scored, 0.62, 0.15);
    if (picked) {
      return {
        element: picked.winner.element,
        tier: "testid_css",
        confidence: picked.winner.score,
        reason: `Tier3[testid_css] 命中 ${picked.winner.element.ref}（confidence=${picked.winner.score}, margin=${picked.margin.toFixed(2)}, anchors=${picked.winner.anchors.join(",")}）`
      };
    }
  }

  // Tier 4: relative_anchor — nearText / anchorText / pathHints structural anchor
  if (meta.expectedNearTexts.length > 0 || meta.expectedPathHints.length > 0) {
    const tier4Scored: TierCandidate[] = [];
    const nearTokens = tokenizeIntent(meta.expectedNearTexts.join(" "));
    const expectedHintSet = meta.expectedPathHints.map(normalizeStr).filter(Boolean);

    for (const el of candidates) {
      let score = 0;
      const anchors: string[] = [];

      if (meta.expectedNearTexts.length > 0 && el.nearText) {
        let bestNear = 0;
        for (const nt of meta.expectedNearTexts) {
          const e = normalizeStr(nt);
          const a = normalizeStr(el.nearText);
          if (e && a) {
            if (a === e) bestNear = 1.0;
            else if (a.includes(e) || e.includes(a)) bestNear = Math.max(bestNear, 0.8);
          }
        }
        bestNear = Math.max(bestNear, tokenOverlapScore(nearTokens, el.nearText));
        if (bestNear > 0) {
          score += bestNear * 0.65;
          anchors.push(`nearText:${bestNear.toFixed(2)}`);
        }
      }

      if (expectedHintSet.length > 0 && el.pathHints?.length) {
        const actualHintSet = new Set(el.pathHints.map(normalizeStr));
        const hits = expectedHintSet.filter(h => actualHintSet.has(h)).length;
        if (hits > 0) {
          const ratio = hits / expectedHintSet.length;
          score += ratio * 0.35;
          anchors.push(`pathHints:${hits}/${expectedHintSet.length}`);
        }
      }

      if (score > 0 && meta.expectedRole) {
        const actualRole = step.route === "phone" ? el.className : el.role;
        if (actualRole && normalizeStr(actualRole) === normalizeStr(meta.expectedRole)) {
          score += 0.15;
          anchors.push(`role:${meta.expectedRole}`);
        }
      }

      if (score > 0) {
        tier4Scored.push({ element: el, score: Number(Math.min(0.88, score).toFixed(4)), anchors });
      }
    }
    const picked = pickUniqueWinner(tier4Scored, 0.55, 0.15);
    if (picked) {
      return {
        element: picked.winner.element,
        tier: "relative_anchor",
        confidence: picked.winner.score,
        reason: `Tier4[relative_anchor] 命中 ${picked.winner.element.ref}（confidence=${picked.winner.score}, margin=${picked.margin.toFixed(2)}, anchors=${picked.winner.anchors.join(",")}）`
      };
    }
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
  let healTier: FlowHealTier = "resolver";
  let healConfidence = 0.9;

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
        healTier = "resolver";
        healConfidence =
          typeof suggestion.confidence === "number" && Number.isFinite(suggestion.confidence)
            ? Math.max(0, Math.min(1, suggestion.confidence))
            : 0.9;
      }
    }
  }

  // 2) Fallback deterministic 4-tier matching when no external resolver was provided or resolver returned null
  if (!chosenElement) {
    const fallback = fourTierFallbackHeal(ctx.step, ctx.observation);
    if (fallback) {
      chosenElement = fallback.element;
      proposedLocator = buildProposedLocator(ctx.step.route, ctx.step.locator, fallback.element);
      healReason = fallback.reason;
      healTier = fallback.tier;
      healConfidence = fallback.confidence;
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
    element: chosenElement,
    tier: healTier,
    confidence: healConfidence
  };
}

export function createCanaryPatchFromHeal(
  store: FlowStore,
  flow: FlowIRv1,
  step: FlowStep,
  proposedLocator: FlowLocator,
  reason: string,
  options: { tier?: FlowHealTier; confidence?: number } = {}
): CanaryPatch {
  return store.addCanaryPatch({
    flowName: flow.name,
    baseRevision: flow.revision,
    stepId: step.id,
    originalLocator: step.locator,
    proposedLocator,
    reason,
    tier: options.tier,
    confidence: options.confidence
  });
}
