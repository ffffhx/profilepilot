import type { SitePlan, SiteResult } from "./catalog";
import type { SiteTransport } from "./runner";

export const XIAOHONGSHU_LANDING = "https://www.xiaohongshu.com/explore";
const XHS_SEARCH_ORIGIN = "https://so.xiaohongshu.com";
const XHS_FEED_ORIGIN = "https://edith.xiaohongshu.com";

export function isXiaohongshuApiOperation(operation: string): boolean {
  return operation === "xiaohongshu.search" || operation === "xiaohongshu.detail";
}

/**
 * 在已登录页面的 MAIN world 内执行：用页面自带的 webmssdk（window.mnsv2 + 页面 webpack 模块）
 * 生成 X-s / X-S-Common，再在页面内 fetch 小红书只读接口。不导出 cookie、不经过 Node 网络。
 * 函数会被 toString() 后放进 Runtime.evaluate，所以不能引用外部作用域。
 */
export async function readXiaohongshuApi(plan: SitePlan): Promise<SiteResult> {
  const op = plan.operation;
  const p: Record<string, any> = plan.params || {};
  const result: SiteResult = {
    version: 1, operation: op, status: "ok",
    source: { url: location.href, method: "browser-fetch", checkedAt: new Date().toISOString() },
    effective: { ...p }, items: [],
    pagination: { next: null, hasMore: null },
    completeness: { scope: "requested-page", complete: true, reasons: [] },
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
  const randomHex = (bytes: number) =>
    Array.from(crypto.getRandomValues(new Uint8Array(bytes)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  const randomSearchId = () => {
    let out = "";
    while (out.length < 20) out += Math.floor(Math.random() * 36).toString(36);
    return out.slice(0, 20);
  };
  const randomUuid = () =>
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
          const r = (Math.random() * 16) | 0;
          return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
        });

  try {
    if (location.protocol !== "https:" || location.hostname !== "www.xiaohongshu.com") {
      fail("ORIGIN_MISMATCH", "当前标签页不在小红书网站内。");
    }
    access(location.origin);

    const w: any = window;
    if (!w.__ppXhsSign) {
      if (!w.__ppXhsReq) {
        const chunk = w.webpackChunkxhs_pc_web;
        if (!chunk || typeof chunk.push !== "function") fail("NOT_READY", "小红书页面尚未加载完成。");
        let reqFn: any = null;
        chunk.push([["__pp_xhs_" + Date.now()], {}, function (r: any) { reqFn = r; }]);
        if (!reqFn) fail("NOT_READY", "无法定位页面中的签名模块。");
        w.__ppXhsReq = reqFn;
      }
      const req = w.__ppXhsReq;
      const find = (pred: (e: any) => boolean, fallback: number) => {
        const cache = req.c || {};
        for (const id of Object.keys(cache)) {
          try {
            const e = cache[id] && cache[id].exports;
            if (e && pred(e)) return e;
          } catch (err) {
            /* ignore module errors */
          }
        }
        try { return req(fallback); } catch (err) { return null; }
      };
      const ed = find((e) => e && typeof e.Pu === "function" && typeof e.xE === "function" && typeof e.lz === "function" && typeof e.tb === "function", 384);
      const wm = find((e) => e && typeof e.i8 === "string" && typeof e.mj === "string" && typeof e.q2 === "string", 29178);
      const v = find((e) => e && typeof e.SW === "function" && typeof e.hF === "function", 87501);
      if (!ed || !wm || !v || typeof w.mnsv2 !== "function") fail("NOT_READY", "小红书签名组件尚未就绪。");
      w.__ppXhsSign = function (urlPath: string, data: string) {
        let c = urlPath;
        if (data !== null && typeof data === "object") c += JSON.stringify(data);
        else if (typeof data === "string") c += data;
        const u = ed.Pu(c), h = ed.Pu(urlPath);
        const v3 = w.mnsv2(c, u, h);
        const S = {
          x0: wm.i8, x1: "xhs-pc-web", x2: w[wm.mj] || "PC", x3: v3,
          x4: data ? typeof data : "", x5: u,
        };
        const xs = "XYS_" + ed.xE(ed.lz(JSON.stringify(S)));
        const a1raw = document.cookie.split("; ").find((x: string) => x.startsWith("a1=")) || "";
        const V = localStorage.getItem(wm.q2);
        const G = localStorage.getItem(wm.z7) || wm.fI;
        const K = localStorage.getItem(wm.br) + ";" + w._dsl;
        const plat = w[wm.mj] || "Windows";
        const ea = {
          s0: v.SW(plat), s1: "", x0: G, x1: wm.i8, x2: plat, x3: "xhs-pc-web",
          x4: localStorage.getItem("webBuild") || "6.67.2", x5: a1raw.slice(3),
          x6: "", x7: "", x8: V, x9: ed.tb("" + "" + V),
          x10: Number(sessionStorage.getItem(wm.DY)) || 0, x11: "normal", x12: K,
        };
        const xsc = ed.xE(ed.lz(JSON.stringify(ea)));
        return JSON.stringify({ xs, xsc });
      };
    }
    const sign = w.__ppXhsSign as (path: string, body: string) => string;

    const post = async (origin: string, path: string, body: string) => {
      access(origin);
      const sig = JSON.parse(sign(path, body)) as { xs: string; xsc: string };
      const response = await fetch(origin + path, {
        method: "POST",
        credentials: "include",
        headers: {
          accept: "application/json, text/plain, */*",
          "content-type": "application/json;charset=UTF-8",
          "x-b3-traceid": randomHex(8),
          "x-xray-traceid": randomHex(16),
          "x-s": sig.xs,
          "x-t": String(Date.now()),
          "x-s-common": sig.xsc,
        },
        body,
        signal: AbortSignal.timeout(15000),
      });
      const text = await response.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch (err) { /* not JSON */ }
      return { status: response.status, json, text };
    };

    const reject = (res: { status: number; json: any; text: string }, label: string): never => {
      const code = res.json && res.json.code;
      const msg = res.json && (res.json.msg || res.json.message);
      if (res.status === 401 || res.status === 403 || res.status === 412 || code === 300011) {
        fail("ACCESS_BLOCKED", `${label}被拒绝：${msg || "HTTP " + res.status}`);
      }
      if (code === -100 || /登录/.test(String(msg || ""))) fail("LOGIN_REQUIRED", `${label}需要登录：${String(msg || "")}`);
      if (res.status === 429 || res.status === 461 || res.status === 503) {
        fail("RATE_LIMITED", `${label}被限流：${msg || "HTTP " + res.status}`);
      }
      if (!res.json) fail(res.status === 200 ? "NOT_JSON" : "HTTP_ERROR", `${label}返回非 JSON（HTTP ${res.status}）。`);
      fail("SITE_REJECTED", `${label}拒绝请求（${String(code)}）：${String(msg || "").slice(0, 160)}`);
    };

    if (op === "xiaohongshu.search") {
      const query = String(p.query || "").trim();
      if (!query) fail("INVALID_INPUT", "搜索词不能为空。");
      const sort = String(p.sort || "general");
      const sortTag: Record<string, string> = {
        general: "general", latest: "time_descending", likes: "popularity_descending",
        comments: "comment_descending", collects: "collect_descending",
      };
      const itemOffset = Math.max(0, Number(p.itemOffset || 0));
      const limit = Math.max(1, Number(p.limit || 20));
      const wantEnd = itemOffset + limit;
      const searchId = randomSearchId();
      const sessionId = randomUuid();
      const rows: any[] = [];
      let page = 1, hasMore: boolean | null = null, pages = 0;
      const maxPages = 5;
      while (rows.length < wantEnd && pages < maxPages) {
        const body = JSON.stringify({
          keyword: query, page, page_size: 20, search_id: searchId, sort, note_type: 0,
          ext_flags: [],
          filters: [
            { tags: [sortTag[sort] || "general"], type: "sort_type" },
            { tags: ["不限"], type: "filter_note_type" },
            { tags: ["不限"], type: "filter_note_time" },
            { tags: ["不限"], type: "filter_note_range" },
            { tags: ["不限"], type: "filter_pos_distance" },
          ],
          geo: "", image_formats: ["jpg", "webp", "avif"], session_id: sessionId,
        });
        const res = await post("https://so.xiaohongshu.com", "/api/sns/web/v2/search/notes", body);
        if (res.status !== 200 || !res.json || res.json.code !== 0) reject(res, "小红书搜索接口");
        const data = res.json.data;
        if (!data || !Array.isArray(data.items)) fail("SCHEMA_CHANGED", "小红书搜索响应缺少结果列表。");
        for (const entry of data.items) if (entry && entry.note_card) rows.push(entry);
        hasMore = typeof data.has_more === "boolean" ? data.has_more : null;
        pages++;
        if (!hasMore) break;
        page++;
      }
      if (rows.length < wantEnd && hasMore) partial(`已读取前 ${pages} 页，仍有更多候选；可用 pagination.next 继续。`);
      const mapped = rows.map((entry, index) => {
        const n = entry.note_card;
        const title = n.display_title || n.title || null;
        const id = String(entry.id);
        const token = entry.xsec_token || n.xsec_token || "";
        return {
          id, rank: index + 1, title, titleStatus: title ? "present" : "missing",
          author: (n.user && (n.user.nickname || n.user.nick_name)) || null,
          likes: (n.interact_info && n.interact_info.liked_count) ?? null,
          comments: (n.interact_info && n.interact_info.comment_count) ?? null,
          collects: (n.interact_info && n.interact_info.collected_count) ?? null,
          kind: n.type || null,
          cover: (n.cover && (n.cover.url_default || n.cover.url_pre)) || null,
          xsecToken: token || null,
          url:
            "https://www.xiaohongshu.com/explore/" + id + "?" +
            new URLSearchParams({ xsec_token: token, xsec_source: "pc_search" }),
        };
      });
      const items = mapped.slice(itemOffset, itemOffset + limit);
      result.items = items.map((item, index) => ({ ...item, rank: itemOffset + index + 1 }));
      const more = hasMore === true || mapped.length > itemOffset + result.items.length;
      result.pagination = {
        hasMore: more,
        next: more ? { ...p, itemOffset: itemOffset + result.items.length } : null,
      };
      const numbers = (key: string) => items.map((it: any) => Number(String(it[key] ?? "").replace(/[^\d.]/g, "")));
      const descending = (vals: number[]) =>
        vals.length > 0 && vals.every((v, i) => Number.isFinite(v) && (i === 0 || vals[i - 1] >= v));
      let verified = sort === "general";
      if (sort === "likes") verified = descending(numbers("likes"));
      else if (sort === "comments") verified = descending(numbers("comments"));
      else if (sort === "collects") verified = descending(numbers("collects"));
      else if (sort === "latest") verified = false;
      result.effective = {
        ...p, sortVerified: verified, searchId, sessionId, pagesRead: pages,
        api: "https://so.xiaohongshu.com/api/sns/web/v2/search/notes",
        filters: [
          { type: "sort_type", tags: [sortTag[sort] || "general"] },
          { type: "filter_note_type", tags: ["不限"] },
          { type: "filter_note_time", tags: ["不限"] },
          { type: "filter_note_range", tags: ["不限"] },
          { type: "filter_pos_distance", tags: ["不限"] },
        ],
      };
      if (sort !== "general" && !verified) partial("已按请求的排序取回结果，但返回字段不足以确认排序。");
      if (!mapped.length) {
        if (hasMore) fail("SCHEMA_CHANGED", "搜索结果为空但 has_more 为真，无法确认空结果。");
        result.status = "empty";
        result.completeness.complete = true;
      }
    } else if (op === "xiaohongshu.detail") {
      const target = String(p.url || "");
      let parsed: URL;
      try {
        parsed = new URL(target);
      } catch (err) {
        fail("INVALID_INPUT", "无效的笔记链接。");
      }
      const match = parsed.pathname.match(/^\/(?:explore|discovery\/item)\/([a-f0-9]{24})\/?$/);
      if (!match) fail("INVALID_INPUT", "需要小红书笔记的完整链接。");
      const id = match[1];
      const xsec = parsed.searchParams.get("xsec_token") || "";
      const body = JSON.stringify({
        source_note_id: id, image_formats: ["jpg", "webp", "avif"],
        extra: { need_body_topic: "1" }, xsec_token: xsec, xsec_source: "pc_feed",
      });
      const res = await post("https://edith.xiaohongshu.com", "/api/sns/web/v1/feed", body);
      if (res.status !== 200 || !res.json || res.json.code !== 0) reject(res, "小红书笔记详情接口");
      const entry = (res.json.data && Array.isArray(res.json.data.items) && res.json.data.items[0]) || null;
      const n = entry && (entry.note_card || entry);
      if (!n) fail("SCHEMA_CHANGED", "小红书详情接口没有返回笔记。");
      result.items = [{
        id, title: n.title || n.display_title || null, text: n.desc || "",
        author: (n.user && (n.user.nickname || n.user.nick_name)) || null,
        kind: n.type || null, publishedAt: n.time ?? null, stats: n.interact_info || null, url: target,
      }];
      result.completeness.scope = "note-detail";
      result.effective = { ...p, id };
    } else {
      fail("UNSUPPORTED", "不支持的小红书操作。");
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

/**
 * 主进程侧：确认当前标签页在小红书 www 域，等待页面/签名组件就绪，然后调用页面内的接口适配器。
 * 不打开搜索页/详情页，不经过网页 UI。
 */
export async function runXiaohongshuApiAdapter(plan: SitePlan, transport: SiteTransport): Promise<SiteResult> {
  const start = Date.now();
  let calls = 0;
  plan.access = transport.access;
  const apiOrigin = plan.operation === "xiaohongshu.detail" ? XHS_FEED_ORIGIN : XHS_SEARCH_ORIGIN;
  transport.check?.(XIAOHONGSHU_LANDING);
  transport.check?.(apiOrigin + "/");
  const evaluate = async (expression: string) => {
    transport.check?.(XIAOHONGSHU_LANDING);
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
    onSite = u.protocol === "https:" && u.hostname === "www.xiaohongshu.com";
  } catch {
    /* navigate once */
  }
  if (!onSite) {
    transport.check?.(XIAOHONGSHU_LANDING);
    calls++;
    await transport.open(XIAOHONGSHU_LANDING);
  }

  const deadline = Date.now() + 15000;
  let result: SiteResult | null = null;
  while (Date.now() < deadline) {
    try {
      const state = await evaluate(
        "({url: location.href, ready: document.readyState, chunk: !!window.webpackChunkxhs_pc_web, mns: typeof window.mnsv2 === 'function'})",
      );
      const u = new URL(String(state?.url || ""));
      if (u.protocol === "https:" && u.hostname === "www.xiaohongshu.com" && state.ready !== "loading" && state.chunk && state.mns) {
        const value = await evaluate(`(${readXiaohongshuApi.toString()})(${JSON.stringify(plan)})`);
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
  if (!result) throw new Error("小红书接口适配器未就绪：页面未加载完成或签名组件不可用，请检查当前标签页登录状态。");
  result.metrics = { durationMs: Date.now() - start, browserCalls: calls, outputBytes: Buffer.byteLength(JSON.stringify(result)) };
  return result;
}
