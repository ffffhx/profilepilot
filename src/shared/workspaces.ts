export const workspacePages = {
  browser: { file: "index.html", label: "控制台" },
  phones: { file: "phones.html", label: "控制台 · 手机设备" },
  desktop: { file: "desktop.html", label: "控制台 · Windows 桌面" },
  gpui: { file: "gpui.html", label: "控制台 · GPUI 应用" },
  flows: { file: "flows.html", label: "工作流" },
  tools: { file: "tools.html", label: "配套工具" },
  agent: { file: "tasks.html", label: "Agent" },
  "local-apps": { file: "local-apps.html", label: "控制台 · Electron 应用" },
  settings: { file: "settings.html", label: "设置" }
} as const;
export type WorkspaceId = keyof typeof workspacePages;

/** Console tabs retain separate cached panes and API permissions. */
export function workspaceNavigationId(id: WorkspaceId): WorkspaceId {
  return id === "local-apps" || id === "phones" || id === "desktop" || id === "gpui" ? "browser" : id;
}

/** Only bundled workspaces in the shell's own directory are navigation targets. */
export function workspaceRoute(href: string, base: string): { id: WorkspaceId; url: URL } | undefined {
  try {
    const url = new URL(href, base);
    for (const [id, page] of Object.entries(workspacePages)) {
      const expected = new URL(page.file, base);
      if (url.protocol === expected.protocol && url.host === expected.host && url.pathname === expected.pathname &&
          !url.username && !url.password && url.searchParams.get("mode") !== "mini") {
        return { id: id as WorkspaceId, url };
      }
    }
  } catch { /* Not an application route. */ }
  return undefined;
}
