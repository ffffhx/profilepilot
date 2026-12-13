import type { IphoneSmsStatus } from "../shared/phone-sms";

function addIphoneSync(dialog: HTMLDialogElement): void {
  const section = document.createElement("section");
  section.className = "phone-sms-source";
  section.innerHTML = '<h3>iPhone 短信同步</h3><p>先在 iPhone「设置 → App → 信息 → 短信转发」中打开这台 Mac。首次连接后，新收到的普通短信会进入此收件箱。</p><p role="status"></p><div><button type="button" data-sync disabled>开启同步</button><button type="button" data-permissions hidden>打开完全磁盘访问权限</button></div>';
  dialog.querySelector(".phone-sms-list")!.before(section);
  const toggle = section.querySelector<HTMLButtonElement>("[data-sync]")!;
  const permissions = section.querySelector<HTMLButtonElement>("[data-permissions]")!;
  const feedback = section.querySelector<HTMLElement>('[role="status"]')!;
  let enabled = false;
  let timer: number | undefined;
  let revision = 0;
  const update = async (operation: Promise<IphoneSmsStatus>) => {
    const current = ++revision;
    window.clearTimeout(timer);
    try {
      const status = await operation;
      if (!dialog.open || current !== revision) return;
      enabled = status.enabled;
      toggle.textContent = enabled ? "关闭同步" : "开启同步";
      toggle.disabled = false;
      permissions.hidden = status.state !== "permission";
      feedback.textContent = status.message || (status.state === "ready" ? "已连接 Mac 信息，正在等待新短信。" : enabled ? "正在连接 Mac 信息…" : "同步已关闭。");
    } catch {
      if (!dialog.open || current !== revision) return;
      feedback.textContent = "无法读取同步状态，请重试。";
      toggle.disabled = true;
    }
    if (enabled || toggle.disabled) timer = window.setTimeout(() => void update(window.phones.iphoneSmsStatus()), 5000);
  };
  toggle.onclick = () => {
    toggle.disabled = true;
    void update(window.phones.iphoneSmsSync(!enabled));
  };
  permissions.onclick = () => {
    void window.phones.iphoneSmsOpenPermissions().catch(() => {
      feedback.textContent = "请在 Mac「系统设置 → 隐私与安全性 → 完全磁盘访问权限」中添加当前应用。";
    });
  };
  dialog.addEventListener("close", () => window.clearTimeout(timer), { once: true });
  void update(window.phones.iphoneSmsStatus());
}

export function attachSmsInbox(header: HTMLElement): void {
  const open = document.createElement("button");
  open.className = "phone-text-button";
  open.dataset.smsInbox = "";
  open.textContent = "短信收件箱";
  header.append(open);
  open.addEventListener("click", () => {
    const dialog = document.createElement("dialog");
    dialog.className = "phone-connect-dialog phone-sms-dialog";
    dialog.setAttribute("aria-label", "短信收件箱");
    dialog.innerHTML = '<header><h2>短信收件箱</h2><button aria-label="关闭">×</button></header><div class="phone-sms-list" aria-live="polite">正在读取…</div>';
    const list = dialog.querySelector<HTMLElement>(".phone-sms-list")!;
    let revision = 0;
    const refresh = async () => {
      const version = ++revision;
      try {
        const messages = await window.phones.smsInbox();
        if (!dialog.open || version !== revision) return;
        list.replaceChildren();
        if (!messages.length) list.textContent = "暂无短信。使用 Android 时，可在配套 App 首页打开「短信同步」并选择这台电脑。";
        for (const sms of messages) {
          const article = document.createElement("article");
          const sender = document.createElement("strong");
          sender.textContent = sms.sender || "未知发送方";
          const meta = document.createElement("small");
          meta.textContent = [sms.deviceName, sms.simNumber && "SIM " + sms.simNumber, new Date(sms.receivedAt).toLocaleString()].filter(Boolean).join(" · ");
          const body = document.createElement("p");
          body.textContent = sms.message;
          article.append(sender, meta, body); list.append(article);
        }
      } catch { if (version === revision) list.textContent = "无法读取短信，请检查系统安全存储后重新打开。"; }
    };
    dialog.querySelector("button")!.addEventListener("click", () => dialog.close());
    document.body.append(dialog); dialog.showModal();
    if (window.desktopWindow?.platform === "darwin") addIphoneSync(dialog);
    const unsubscribe = window.phones.onSmsReceived(() => { void refresh(); });
    dialog.addEventListener("close", () => { unsubscribe(); dialog.remove(); }, { once: true });
    void refresh();
  });
}
