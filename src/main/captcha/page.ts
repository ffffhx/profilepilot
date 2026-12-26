// This function is serialized into the current page's main world. Keep it
// self-contained; never pass provider credentials into the browser.
export function captchaPage(input: { mode: "detect" | "prepare" | "check" | "apply"; selector?: string; nonce?: string; id?: string; token?: string }): any {
  const w = window as any;
  const fail = (code: string, error: string) => ({ ok: false, code, error });
  const roots: ParentNode[] = [];
  const seenRoots = new Set<ParentNode>();
  const waitingRoots: ParentNode[] = [];
  const blockedFrames: string[] = [];
  const addRoot = (root: ParentNode | null | undefined) => {
    if (root && !seenRoots.has(root)) { seenRoots.add(root); roots.push(root); waitingRoots.push(root); }
  };
  addRoot(typeof (document as any).querySelectorAll === 'function' ? document : document.documentElement || document);
  while (waitingRoots.length) {
    const root = waitingRoots.shift()!;
    let elements: Element[] = [];
    try { elements = Array.from(root.querySelectorAll('*')); } catch { /* inaccessible frame/document */ }
    for (const element of elements) {
      try { if (element.shadowRoot) addRoot(element.shadowRoot); } catch { /* closed or inaccessible shadow root */ }
      if (element.tagName === 'IFRAME') {
        try {
          const doc = (element as HTMLIFrameElement).contentDocument;
          if (doc) addRoot(doc);
          else {
            const src = (element.getAttribute('src') || '');
            if (/captcha|recaptcha|hcaptcha|turnstile|challenges\.cloudflare\.com|mtcaptcha/i.test(src)) blockedFrames.push(src);
          }
        } catch { /* cross-origin frame */ }
      }
    }
  }
  const interstitial = Boolean(w._cf_chl_opt || document.querySelector('#challenge-running, #challenge-stage, form#challenge-form'));
  const nodes = roots.flatMap(root => Array.from(root.querySelectorAll<HTMLElement>(
    '.cf-turnstile[data-sitekey], .g-recaptcha[data-sitekey], .h-captcha[data-sitekey], .mtcaptcha'
  )));
  const unsupported: Array<{ kind: string; reason: string; src?: string }> = [];
  const addUnsupported = (kind: string, reason: string, src?: string) => {
    if (!unsupported.some(item => item.kind === kind && item.src === src)) unsupported.push({ kind, reason, ...(src ? { src } : {}) });
  };
  for (const script of roots.flatMap(root => Array.from(root.querySelectorAll('script[src]')))) {
    const src = script.getAttribute('src') || '';
    if (/recaptcha\/enterprise\.js/i.test(src)) addUnsupported('recaptcha-v2-enterprise', 'reCAPTCHA Enterprise 需要 enterprisePayload/s 等页面参数，请用 submit/result 提任务。', src);
    else if (/recaptcha\/api\.js/i.test(src) && /[?&]render=/.test(src) && !/[?&]render=explicit(?:&|$)/.test(src)) {
      addUnsupported('recaptcha-v3', 'reCAPTCHA v3 通常由站点 JS 直接执行并提交，需专门适配或使用 submit/result。', src);
    }
  }
  if (nodes.some(node => node.hasAttribute('data-enterprise')) || (w.hcaptchaConfig && typeof w.hcaptchaConfig === 'object'
    && (w.hcaptchaConfig.enterprise === true || w.hcaptchaConfig.enterprise === 'true'))) {
    addUnsupported('hcaptcha-enterprise', 'hCaptcha Enterprise 需要 rqdata/enterprisePayload，请用 submit/result 提任务。');
  }
  if (interstitial) addUnsupported('cloudflare-challenge', '整页 Cloudflare challenge 需要专门适配；请用 submit/result 提任务。');
  for (const src of [...new Set(blockedFrames)]) addUnsupported('cross-origin-iframe', '验证码位于跨域 iframe，当前 page 脚本无法访问；需要 CDP frame 适配。', src);
  const describe = (node: HTMLElement) => {
    const turnstile = node.classList.contains('cf-turnstile');
    const hcaptcha = node.classList.contains('h-captcha');
    const mtcaptcha = node.classList.contains('mtcaptcha');
    const view = (node.ownerDocument?.defaultView as any) || w;
    const config = mtcaptcha && view.mtcaptchaConfig && typeof view.mtcaptchaConfig === 'object' ? view.mtcaptchaConfig : null;
    const kind = turnstile ? 'turnstile' : hcaptcha ? 'hcaptcha' : mtcaptcha ? 'mtcaptcha' : 'recaptcha-v2';
    const responseName = node.getAttribute('data-response-field-name') || (
      turnstile ? 'cf-turnstile-response' : hcaptcha ? 'h-captcha-response' : mtcaptcha ? 'mtcaptcha-verifiedtoken' : 'g-recaptcha-response'
    );
    return {
      kind,
      sitekey: node.getAttribute('data-sitekey') || (mtcaptcha && typeof config?.sitekey === 'string' ? config.sitekey : ''),
      action: node.getAttribute('data-action') || (mtcaptcha && typeof config?.action === 'string' ? config.action : ''),
      data: node.getAttribute('data-cdata') || '',
      callback: node.getAttribute('data-callback') || (mtcaptcha && typeof config?.['verified-callback'] === 'string' ? config['verified-callback'] : ''),
      callbackArg: mtcaptcha ? 'state' : 'token',
      invisible: node.getAttribute('data-size') === 'invisible',
      responseName
    };
  };
  if (input.mode === 'detect') return {
    ok: true, status: interstitial ? 'unsupported_challenge' : nodes.length ? 'detected' : 'not_detected',
    interstitial, widgets: nodes.map(describe), unsupported,
    note: '自动处理支持主文档、同源 iframe 和开放 Shadow DOM 中的 Turnstile / hCaptcha / reCAPTCHA v2 / MTCaptcha 组件；unsupported 列出需要 submit/result 或 CDP frame 适配的类型。'
  };
  if (interstitial) return fail('CAPTCHA_UNSUPPORTED_CHALLENGE', '整页 Cloudflare 挑战需要专门适配；未提交付费任务。可使用 submit/result 处理已提取的服务商任务参数。');
  let store = w.__profilepilotCaptchaV1;
  let state = store?.ids?.get(input.id);
  if (input.mode === 'prepare') {
    let candidates = nodes;
    if (input.selector) {
      try { candidates = nodes.filter(node => node.matches(input.selector!)); }
      catch { return fail('CAPTCHA_INVALID_ARGUMENTS', 'selector 不是有效的 CSS 选择器。'); }
    }
    if (!candidates.length) {
      if (unsupported.length) return fail('CAPTCHA_UNSUPPORTED_CHALLENGE', `检测到暂不自动处理的验证码（${unsupported[0].kind}）；请使用 submit/result 手动提交任务。`);
      return fail('CAPTCHA_NOT_DETECTED', '未找到支持自动处理的验证码组件；未提交付费任务。');
    }
    if (candidates.length !== 1) return fail('CAPTCHA_AMBIGUOUS', '页面有多个验证码，请用 --selector 明确选择组件。');
    const node = candidates[0], info = describe(node);
    // Reject Enterprise/v3 rather than purchasing the wrong task type.
    if (info.kind === 'recaptcha-v2' && (document.querySelector('script[src*="recaptcha/enterprise.js"]') || node.hasAttribute('data-action'))) return fail('CAPTCHA_UNSUPPORTED_CHALLENGE', '此 reCAPTCHA 可能为 v3 / Enterprise；请使用 submit/result 明确任务类型。');
    if (info.kind === 'hcaptcha' && unsupported.some(item => item.kind === 'hcaptcha-enterprise')) return fail('CAPTCHA_UNSUPPORTED_CHALLENGE', '此 hCaptcha 可能需要 Enterprise/rqdata 参数；请使用 submit/result 明确任务类型。');
    const signature = JSON.stringify(info);
    if (!store?.nodes || !store?.ids) {
      store = { nodes: new WeakMap(), ids: new Map() };
      w.__profilepilotCaptchaV1 = store;
    }
    state = store.nodes.get(node);
    if (!state || state.node !== node || state.signature !== signature || state.url !== location.href) {
      if (state) store.ids.delete(state.id);
      state = { id: input.nonce, node, signature, url: location.href, info, applied: false };
      store.nodes.set(node, state);
      store.ids.set(state.id, state);
    }
  }
  if (!state || (input.id && state.id !== input.id) || !state.node.isConnected || state.url !== location.href || JSON.stringify(describe(state.node)) !== state.signature) return fail('CAPTCHA_PAGE_CHANGED', '页面或验证码已变化；旧结果不会写入，勿自动重新付费。');
  if (state.applied) return { ok: true, status: 'already_applied', id: state.id };
  if (state.applying) return fail('CAPTCHA_APPLY_UNCERTAIN', '上次填回已开始，但完成状态不明；请观察网页，勿重放。');
  const info = state.info;
  const scopeOf = (node: HTMLElement): ParentNode => node.closest('form') || (
    (typeof node.getRootNode === 'function' ? node.getRootNode() : node.ownerDocument || document) as ParentNode
  );
  const root = scopeOf(state.node);
  // Only touch the selected widget's fields. Shared forms must be unambiguous.
  const matches = (container: ParentNode) => Array.from(container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')).filter(n => n.name === info.responseName);
  let fields = matches(state.node);
  if (!fields.length && nodes.filter(n => scopeOf(n) === root && describe(n).responseName === info.responseName).length === 1) fields = matches(root);
  let callback: Function | undefined, receiver: any = (state.node.ownerDocument?.defaultView as any) || w;
  if (info.callback) {
    let parts = info.callback.split('.');
    if (['window', 'globalThis', 'self'].includes(parts[0])) parts = parts.slice(1);
    if (parts.length && parts.every((part: string) => /^[\w$]+$/.test(part) && !['__proto__', 'prototype', 'constructor'].includes(part))) {
      for (const part of parts.slice(0, -1)) receiver = receiver?.[part];
      if (typeof receiver?.[parts.at(-1)] === 'function') callback = receiver[parts.at(-1)];
    }
    if (!callback) return fail('CAPTCHA_CALLBACK_UNAVAILABLE', '验证码回调不可用；需要页面专门适配，未自动填回。');
  }
  if (!fields.length && !callback) return fail('CAPTCHA_CALLBACK_UNAVAILABLE', '未找到验证码响应字段或公开回调；未提交付费任务。');
  if (fields.some(field => Boolean(field.value))) return { ok: true, status: 'response_present', id: state.id };
  if (input.mode !== 'apply') return { ok: true, status: 'prepared', id: state.id, url: state.url, ...info };
  if (!input.token) return fail('CAPTCHA_RESPONSE_INVALID', '解题结果缺少 token。');
  state.applying = true; // set before events/callbacks, which may navigate or throw
  try {
    for (const field of fields) {
      const view = (field.ownerDocument?.defaultView as any) || window;
      const InputCtor = view.HTMLInputElement || HTMLInputElement;
      const TextAreaCtor = view.HTMLTextAreaElement || HTMLTextAreaElement;
      const EventCtor = view.Event || Event;
      const prototype = field.tagName === 'TEXTAREA' ? TextAreaCtor.prototype : InputCtor.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, input.token);
      field.dispatchEvent(new EventCtor('input', { bubbles: true }));
      field.dispatchEvent(new EventCtor('change', { bubbles: true }));
    }
    if (callback) {
      if (info.callbackArg === 'state') callback.call(receiver, {
        element: state.node, domID: state.node.id || '', verifiedToken: input.token, isVerified: true, isVisible: true
      });
      else callback.call(receiver, input.token);
    }
    state.applied = true;
    return { ok: true, status: 'applied', id: state.id, fields: fields.length, callbackInvoked: Boolean(callback), verified: false };
  } catch { return fail('CAPTCHA_APPLY_UNCERTAIN', '凭证填回或回调执行未确认；请观察网页，勿重放。'); }
}

export const captchaExpression = (input: Parameters<typeof captchaPage>[0]): string => `(${captchaPage.toString()})(${JSON.stringify(input)})`;
