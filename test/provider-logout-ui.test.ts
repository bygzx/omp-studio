// 账号登出的界面部分（静态渲染）：登出结果区分本机凭据删除、provider 撤销失败和仍能取到凭据的来源；
// connection.disconnectLabel 和 manage 链接按 omp 返回展示，非 http/https 的 manage 地址不画成链接。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/renderer/src/i18n/use-t.ts", async () => {
  const { createT } = await import("../src/shared/i18n/index.ts");
  return { useT: () => createT("zh-CN"), useLocale: () => "zh-CN" };
});

const noop = (): void => undefined;
const doc = {
  addEventListener: noop,
  removeEventListener: noop,
  visibilityState: "visible",
  body: null,
  documentElement: null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => ({ style: {}, setAttribute: noop, appendChild: noop }),
};
Object.assign(globalThis, {
  document: doc,
  localStorage: new Proxy({}, { get: () => noop }),
  window: {
    studio: new Proxy({}, { get: () => () => Promise.resolve({}) }),
    addEventListener: noop,
    removeEventListener: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    innerWidth: 1024,
    innerHeight: 768,
    localStorage: new Proxy({}, { get: () => noop }),
  },
});

const { AccountsBody, LogoutResultBody, externalLink, logoutWarnings } = await import(
  // @ts-expect-error -- tsconfig.node 没开 jsx；这个单测由 vitest 转换 .tsx
  "../src/renderer/src/features/settings/ProviderPanels.tsx"
);
const { ProviderRow } = await import(
  // @ts-expect-error -- tsconfig.node 没开 jsx；这个单测由 vitest 转换 .tsx
  "../src/renderer/src/features/settings/ProviderRow.tsx"
);

const connection = {
  disconnectLabel: "断开 provider 账号",
  manage: { label: "管理访问", url: "https://provider.example/manage" },
};

const account = {
  credentialId: 1,
  provider: "anthropic",
  label: "first@example.com",
  detail: "Connected",
  type: "oauth" as const,
  active: true,
  connection,
};

describe("登出结果辅助函数", () => {
  it("只有 signOutError 或 remainingSource 非空才算带警告", () => {
    expect(logoutWarnings({})).toBeNull();
    expect(logoutWarnings({ signOutError: "  ", remainingSource: "" })).toBeNull();
    expect(logoutWarnings({ signOutError: "revoke failed" })).toEqual({ signOutError: "revoke failed" });
    expect(logoutWarnings({ remainingSource: "env: KEY" })).toEqual({ remainingSource: "env: KEY" });
    expect(logoutWarnings({ signOutError: "revoke failed", remainingSource: "env: KEY" })).toEqual({
      signOutError: "revoke failed",
      remainingSource: "env: KEY",
    });
  });

  it("外链白名单只放行 http/https", () => {
    expect(externalLink("https://provider.example/manage")).toBe("https://provider.example/manage");
    expect(externalLink("http://provider.example/manage")).toBe("http://provider.example/manage");
    expect(externalLink("javascript:alert(1)")).toBeNull();
    expect(externalLink("file:///etc/passwd")).toBeNull();
    expect(externalLink("not a url")).toBeNull();
  });
});

describe("LogoutResultBody", () => {
  it("区分本机凭据已删除和 provider 撤销失败，并展示 remainingSource 与 manage 链接", () => {
    const html = renderToStaticMarkup(
      createElement(LogoutResultBody, {
        providerName: "Anthropic",
        signOutError: "The host did not confirm revocation",
        remainingSource: "env: ANTHROPIC_API_KEY",
        connection,
      }),
    );
    expect(html).toContain('data-testid="logout-local-removed"');
    expect(html).toContain("已删除本机保存的凭据");
    expect(html).toContain('data-testid="logout-signout-error"');
    expect(html).toContain("The host did not confirm revocation");
    expect(html).toContain('data-testid="logout-remaining-source"');
    expect(html).toContain("Anthropic");
    expect(html).toContain("env: ANTHROPIC_API_KEY");
    expect(html).toContain('data-testid="logout-manage"');
    expect(html).toContain("管理访问");
  });

  it("非 http/https 的 manage 地址不画成链接", () => {
    const html = renderToStaticMarkup(
      createElement(LogoutResultBody, {
        providerName: "Anthropic",
        signOutError: "revoke failed",
        connection: { disconnectLabel: "Disconnect", manage: { label: "Manage", url: "javascript:alert(1)" } },
      }),
    );
    expect(html).not.toContain('data-testid="logout-manage"');
    expect(html).not.toContain("Manage");
  });

  it("只有 remainingSource 时也提示账号没有完全清空", () => {
    const html = renderToStaticMarkup(
      createElement(LogoutResultBody, { providerName: "Anthropic", remainingSource: "env: ANTHROPIC_API_KEY" }),
    );
    expect(html).toContain('data-testid="logout-remaining-source"');
    expect(html).not.toContain('data-testid="logout-signout-error"');
  });
});

describe("AccountsBody 与 ProviderRow 的 connection 展示", () => {
  it("选账号列表按 omp 返回展示 disconnectLabel 和 manage 链接", () => {
    const html = renderToStaticMarkup(createElement(AccountsBody, { accounts: [account], busy: false, onPick: noop }));
    expect(html).toContain("断开 provider 账号");
    expect(html).toContain('data-testid="account-manage-1"');
    expect(html).toContain("管理访问");
  });

  it("选账号列表的 manage 地址不合法时不画链接", () => {
    const html = renderToStaticMarkup(
      createElement(AccountsBody, {
        accounts: [{ ...account, connection: { ...connection, manage: { label: "Manage", url: "file:///x" } } }],
        busy: false,
        onPick: noop,
      }),
    );
    expect(html).not.toContain('data-testid="account-manage-1"');
  });

  it("单个账号的卡片用 disconnectLabel 作退出按钮名，并展示 manage 链接", () => {
    const html = renderToStaticMarkup(
      createElement(ProviderRow, {
        provider: { id: "anthropic", name: "Anthropic", available: true, authenticated: true },
        accounts: [account],
        loginKind: "oauth",
        card: true,
        onFlow: noop,
        onChanged: noop,
      }),
    );
    expect(html).toContain('aria-label="断开 provider 账号"');
    expect(html).toContain('data-testid="provider-signout-anthropic"');
    expect(html).toContain('data-testid="provider-manage-anthropic"');
    expect(html).toContain("管理访问");
  });
});
