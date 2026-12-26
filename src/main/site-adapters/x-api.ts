import type { SitePlan, SiteResult } from "./catalog";
import type { SiteTransport } from "./runner";

export const X_LANDING = "https://x.com/home";

export function isXApiOperation(operation: string): boolean {
  return operation === "x.search";
}

/**
 * 在 x.com 页面 MAIN world 内执行：
 *  - 从 webpack chunk 注册表找 SearchTimeline 的 queryId（会随版本轮换）
 *  - 找导出 jJ 的客户端交易签名模块，调用 jJ("x.com", path, "GET") 生成 x-client-transaction-id
 *  - 用当前登录 cookie（ct0）在页面内 fetch SearchTimeline GraphQL
 * 函数会被 toString() 后放进 Runtime.evaluate，不能引用外部作用域。
 */
export async function readXSearchApi(plan: SitePlan): Promise<SiteResult> {
  const p: Record<string, any> = plan.params || {};
  const result: SiteResult = {
    version: 1, operation: plan.operation, status: "ok",
    source: { url: location.href, method: "browser-fetch", checkedAt: new Date().toISOString() },
    effective: { ...p }, items: [],
    pagination: { next: null, hasMore: null },
    completeness: { scope: "search-page", complete: true, reasons: [] },
  };
  function fail(code: string, message: string): never {
    throw Object.assign(new Error(message), { siteCode: code });
  }
  const partial = (reason: string) => {
    result.status = "partial";
    result.completeness.complete = false;
    result.completeness.reasons.push(reason);
  };
  const access = (origin: string) => {
    if (
      plan.access?.blockedOrigins?.includes(origin) ||
      (plan.access?.allowedOrigins?.length && !plan.access.allowedOrigins.includes(origin))
    ) fail("ACCESS_BLOCKED", "此来源被任务的网站访问设置限制。");
  };

  // X web 客户端 GraphQL 的通用 feature flags（随前端版本可能变化）
  const FEATURES: Record<string, boolean> = {
    rweb_video_screen_enabled: false,
    profile_label_improvements_pcf_label_in_post_enabled: true,
    responsive_web_profile_redirect_enabled: false,
    rweb_tipjar_consumption_enabled: false,
    verified_phone_label_enabled: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
    responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
    premium_content_api_read_enabled: false,
    communities_web_enable_tweet_community_results_fetch: true,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    responsive_web_grok_analyze_button_fetch_trends_enabled: false,
    responsive_web_grok_analyze_post_followups_enabled: true,
    responsive_web_jetfuel_frame: true,
    responsive_web_grok_share_attachment_enabled: true,
    responsive_web_grok_annotations_enabled: true,
    articles_preview_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    tweet_awards_web_tipping_enabled: false,
    content_disclosure_indicator_enabled: true,
    content_disclosure_ai_generated_indicator_enabled: true,
    responsive_web_grok_show_grok_translated_post: true,
    responsive_web_grok_analysis_button_from_backend: true,
    post_ctas_fetch_enabled: true,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: false,
    responsive_web_grok_image_annotation_enabled: true,
    responsive_web_grok_imagine_annotation_enabled: true,
    responsive_web_grok_community_note_auto_translation_is_enabled: false,
    responsive_web_enhance_cards_enabled: false,
  };

  try {
    const host = location.hostname;
    if (location.protocol !== "https:" || !(host === "x.com" || host === "twitter.com" || host === "www.x.com")) {
      fail("ORIGIN_MISMATCH", "当前标签页不在 X 网站内。");
    }
    access(location.origin);

    const w: any = window;
    const chunks = w.webpackChunk_twitter_responsive_web;
    if (!chunks || typeof chunks.push !== "function") fail("NOT_READY", "X 页面尚未加载完成。");
    if (!w.__ppXCache) w.__ppXCache = { ops: {}, signModule: null, signFn: null, require: null };
    const cache = w.__ppXCache;

    const scanModules = () => {
      const nonce = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
      try {
        for (let ci = 0; ci < chunks.length; ci++) {
          let chunk: any = chunks[ci];
          const modules = chunk && chunk[1];
          if (!modules || typeof modules !== "object") continue;
          for (const id of Object.keys(modules)) {
            const mod = modules[id];
            if (typeof mod !== "function") continue;
            let src = "";
            try { src = Function.prototype.toString.call(mod); } catch (err) { continue; }
            if (!src) continue;
            if (!cache.signModule && src.indexOf("jJ:") >= 0 && /jJ:\s*\(\)\s*=>/.test(src)) cache.signModule = id;
            if (src.indexOf("queryId") >= 0 && src.indexOf("operationName") >= 0) {
              const re = /queryId\s*:\s*["']([^"']+)["']\s*,\s*operationName\s*:\s*["']([^"']+)["']/g;
              let m: RegExpExecArray | null;
              while ((m = re.exec(src))) { if (!cache.ops[m[2]]) cache.ops[m[2]] = m[1]; }
              const re2 = /operationName\s*:\s*["']([^"']+)["']\s*,\s*queryId\s*:\s*["']([^"']+)["']/g;
              while ((m = re2.exec(src))) { if (!cache.ops[m[1]]) cache.ops[m[1]] = m[2]; }
            }
          }
        }
      } catch (err) {
        /* ignore scan errors */
      }
      cache.scannedAt = nonce;
    };

    if (!cache.ops.SearchTimeline || !cache.signModule) scanModules();
    const queryId = cache.ops.SearchTimeline;
    if (!queryId) fail("NOT_READY", "未在 X 页面 bundle 中找到 SearchTimeline 查询 ID。");
    if (!cache.signModule) fail("NOT_READY", "未找到 X 的客户端交易签名模块。");

    if (!cache.signFn) {
      if (!cache.require) {
        let reqFn: any = null;
        chunks.push([["__pp_x_" + Date.now()], {}, function (r: any) { reqFn = r; }]);
        if (!reqFn) fail("NOT_READY", "无法取得 X 页面的 webpack require。");
        cache.require = reqFn;
      }
      let mod: any = null;
      try { mod = cache.require(cache.signModule); } catch (err) { mod = null; }
      if (!mod || typeof mod.jJ !== "function") fail("NOT_READY", "X 签名模块没有可用的 jJ 导出。");
      cache.signFn = mod.jJ;
    }

    const query = String(p.query || "").trim();
    if (!query) fail("INVALID_INPUT", "搜索词不能为空。");
    const sort = String(p.sort || "top");
    const product = sort === "latest" ? "Latest" : "Top";
    const limit = Math.max(1, Math.min(50, Number(p.limit || 20)));
    const itemOffset = Math.max(0, Number(p.itemOffset || 0));
    const variables: Record<string, any> = {
      rawQuery: query,
      count: Math.min(40, itemOffset + limit),
      querySource: "typed_query",
      product,
    };
    if (p.cursor) variables.cursor = String(p.cursor);
    const qs = new URLSearchParams();
    qs.set("variables", JSON.stringify(variables));
    qs.set("features", JSON.stringify(FEATURES));
    const path = "/i/api/graphql/" + queryId + "/SearchTimeline";

    let txId = "";
    try { txId = String(await cache.signFn("x.com", path, "GET")); } catch (err) { txId = ""; }

    const ct0m = document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/);
    const ct0 = ct0m ? decodeURIComponent(ct0m[1]) : "";
    if (!ct0) fail("LOGIN_REQUIRED", "需要登录 X 后才能搜索。");
    const headers: Record<string, string> = {
      authorization:
        "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA",
      "x-csrf-token": ct0,
      "x-twitter-auth-type": "OAuth2Session",
      "x-twitter-active-user": "yes",
      "x-twitter-client-language": "en",
      "content-type": "application/json",
    };
    if (txId) headers["x-client-transaction-id"] = txId;

    const res = await fetch("https://x.com" + path + "?" + qs.toString(), {
      method: "GET",
      headers,
      credentials: "include",
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch (err) { json = null; }
    if (res.status === 401 || res.status === 403) fail("ACCESS_BLOCKED", "X 拒绝了请求（" + res.status + "），请检查登录态。");
    if (res.status === 429) fail("RATE_LIMITED", "X 限流（429）。");
    if (res.status === 404) fail("SITE_REJECTED", "X 返回 404：可能 queryId 过期或 x-client-transaction-id 无效。");
    if (!json) fail("NOT_JSON", "X 返回非 JSON（HTTP " + res.status + "）。");
    if (Array.isArray(json.errors) && json.errors.length) {
      fail("SITE_REJECTED", "X GraphQL 错误：" + String(json.errors[0] && (json.errors[0].message || json.errors[0])).slice(0, 160));
    }
    const timeline = json && json.data && json.data.search_by_raw_query && json.data.search_by_raw_query.search_timeline && json.data.search_by_raw_query.search_timeline.timeline;
    if (!timeline) fail("SCHEMA_CHANGED", "X 搜索响应缺少 timeline 结构。");

    const tweets: any[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    const walk = (node: any, depth: number) => {
      if (!node || typeof node !== "object" || depth > 40) return;
      if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) walk(node[i], depth + 1); return; }
      try {
        const tr0 = node.tweet_results && node.tweet_results.result;
        if (tr0) {
          let tr = tr0;
          if (tr.__typename === "TweetWithVisibilityResults" && tr.tweet) tr = tr.tweet;
          if (tr && tr.legacy && tr.rest_id && !seen.has(tr.rest_id)) {
            seen.add(tr.rest_id);
            tweets.push(tr);
          }
        }
        if (node.cursorType === "Bottom" && typeof node.value === "string") cursor = node.value;
      } catch (err) { /* ignore */ }
      for (const k of Object.keys(node)) walk(node[k], depth + 1);
    };
    walk(timeline, 0);

    const mapped = tweets.map((t) => {
      const legacy = t.legacy || {};
      const authorRaw = t.core && t.core.user_results && t.core.user_results.result;
      const author = authorRaw || {};
      const name = (author.core && author.core.name) || (author.legacy && author.legacy.name) || "";
      const screen = (author.core && author.core.screen_name) || (author.legacy && author.legacy.screen_name) || "";
      const id = String(t.rest_id || "");
      return {
        id,
        text: legacy.full_text || "",
        author_id: author.rest_id || "",
        author_name: name,
        author_screen_name: screen,
        created_at: legacy.created_at || "",
        reply_count: legacy.reply_count ?? 0,
        retweet_count: legacy.retweet_count ?? 0,
        like_count: legacy.favorite_count ?? 0,
        quote_count: legacy.quote_count ?? 0,
        bookmark_count: legacy.bookmark_count ?? 0,
        view_count: (t.views && t.views.count) || "",
        lang: legacy.lang || "",
        is_reply: Boolean(legacy.in_reply_to_status_id_str),
        in_reply_to_user_id: legacy.in_reply_to_user_id_str || "",
        conversation_id: legacy.conversation_id_str || "",
        url: screen ? "https://x.com/" + screen + "/status/" + id : "https://x.com/i/status/" + id,
      };
    });

    const items = mapped.slice(itemOffset, itemOffset + limit);
    result.items = items.map((item) => ({ ...item, rank: mapped.indexOf(item) + 1 }));
    const hasMore = Boolean(cursor);
    result.pagination = {
      hasMore,
      next: hasMore ? { ...p, cursor } : null,
    };
    result.effective = { ...p, queryId, product, count: variables.count };
    if (mapped.length > items.length) partial("结果受 limit / itemOffset 限制；可用 pagination.next.cursor 继续翻页。");
    if (!mapped.length) {
      result.status = "empty";
      result.completeness.complete = true;
    }
    return result;
  } catch (error: any) {
    const code = error.siteCode || (error.name === "TimeoutError" ? "FETCH_TIMEOUT" : "FETCH_FAILED");
    const blocked = ["ACCESS_BLOCKED", "LOGIN_REQUIRED", "VERIFICATION_REQUIRED", "RATE_LIMITED"].includes(code);
    return {
      ...result,
      status: blocked ? "blocked" : "error",
      items: [],
      completeness: { scope: result.completeness.scope, complete: false, reasons: [code] },
      error: { code, message: String(error.message || error).slice(0, 500) },
    };
  }
}

/** 主进程侧：确保当前标签页在 x.com，等待 bundle/签名模块就绪，然后调用页面内适配器。 */
export async function runXApiAdapter(plan: SitePlan, transport: SiteTransport): Promise<SiteResult> {
  const start = Date.now();
  let calls = 0;
  plan.access = transport.access;
  transport.check?.(X_LANDING);
  const evaluate = async (expression: string) => {
    transport.check?.(X_LANDING);
    calls++;
    return transport.evaluate(expression);
  };

  let current: any = {};
  try {
    current = await evaluate("({url: location.href, ready: document.readyState})");
  } catch {
    current = {};
  }
  let onSite = false;
  try {
    const u = new URL(String(current.url || ""));
    onSite = u.protocol === "https:" && (u.hostname === "x.com" || u.hostname === "twitter.com" || u.hostname === "www.x.com");
  } catch {
    /* navigate once */
  }
  if (!onSite) {
    transport.check?.(X_LANDING);
    calls++;
    await transport.open(X_LANDING);
  }

  const deadline = Date.now() + 8000;
  let result: SiteResult | null = null;
  let loadError: string | null = null;
  while (Date.now() < deadline) {
    try {
      const state = await evaluate(
        "({url: location.href, ready: document.readyState, chunk: typeof window.webpackChunk_twitter_responsive_web !== 'undefined'})",
      );
      const rawUrl = String(state?.url || "");
      if (rawUrl.startsWith("chrome-error://")) {
        loadError = "x.com 页面加载失败（网络或代理不可达），请先确认浏览器能打开 x.com。";
        break;
      }
      const u = new URL(rawUrl);
      const onX = u.protocol === "https:" && (u.hostname === "x.com" || u.hostname === "twitter.com" || u.hostname === "www.x.com");
      if (onX && state.ready !== "loading" && state.chunk) {
        const value = await evaluate(`(${readXSearchApi.toString()})(${JSON.stringify(plan)})`);
        if (value && value.version === 1 && value.operation === plan.operation && Array.isArray(value.items)) {
          result = value as SiteResult;
          if (result.error?.code !== "NOT_READY") break;
        }
      }
    } catch {
      /* 页面可能仍在加载或导航中，继续等待 */
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (!result) throw new Error(loadError || "X 接口适配器未就绪：页面未加载完成或登录状态不可用，请检查 x.com 标签页。");
  result.metrics = { durationMs: Date.now() - start, browserCalls: calls, outputBytes: Buffer.byteLength(JSON.stringify(result)) };
  return result;
}
