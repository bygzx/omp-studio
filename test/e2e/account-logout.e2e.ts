// 账号登出（OMP-20）：RPC 抛错、带警告返回、完整成功三条路径；区分本机凭据删除与 provider 撤销失败，
// 展示 remainingSource 和 connection.disconnectLabel / manage（外链仍走主进程白名单）。omp 和 IPC 换成替身。
import { rm } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { launchSettings, setLocaleTheme } from "./launch.ts";

test("流程对话框：登出 RPC 抛错、带警告返回和完整成功三种路径，并展示 connection 信息", async () => {
  const { launched, agentDir } = await launchSettings();
  try {
    const { page, app } = launched;
    await app.evaluate(({ ipcMain }) => {
      const state = globalThis as unknown as {
        logoutMode: "warning" | "throw" | "success";
        logoutCalls: unknown[][];
        accounts: Array<{
          credentialId: number;
          provider: string;
          label: string;
          detail: string;
          type: string;
          active: boolean;
          connection: unknown;
        }>;
      };
      state.logoutMode = "warning";
      state.logoutCalls = [];
      const connection = {
        disconnectLabel: "断开 provider 账号",
        manage: { label: "管理访问", url: "https://provider.example/manage" },
      };
      const account = (credentialId: number, label: string, active: boolean) => ({
        credentialId,
        provider: "anthropic",
        label,
        detail: "Connected",
        type: "oauth",
        active,
        connection,
      });
      state.accounts = [account(1, "first@example.com", true), account(2, "second@example.com", false)];
      ipcMain.removeHandler("studio:listLoginProviders");
      ipcMain.handle("studio:listLoginProviders", () => [
        {
          id: "anthropic",
          name: "Anthropic (Claude Pro/Max)",
          available: true,
          authenticated: state.accounts.length > 0,
        },
      ]);
      ipcMain.removeHandler("studio:listAccounts");
      ipcMain.handle("studio:listAccounts", (_event, providerId: string) =>
        providerId === "anthropic" ? state.accounts : [],
      );
      ipcMain.removeHandler("studio:logout");
      ipcMain.handle("studio:logout", (_event, ...args: unknown[]) => {
        state.logoutCalls.push(args);
        if (state.logoutMode === "throw") throw new Error("rpc logout failed");
        if (state.logoutMode === "warning") {
          return {
            signOutError: "The host did not confirm revocation",
            remainingSource: "env: ANTHROPIC_API_KEY",
          };
        }
        // 完整成功：像真 omp 一样删掉这个账号，随后的刷新才会只留下剩下的账号。
        state.accounts = state.accounts.filter((account) => account.credentialId !== args[1]);
        return {};
      });
    });
    await app.evaluate(({ shell }) => {
      const state = globalThis as unknown as { opened: string[] };
      state.opened = [];
      shell.openExternal = (url: string) => {
        state.opened.push(url);
        return Promise.resolve();
      };
    });

    await setLocaleTheme(page, "zh-CN", "light");
    await page.getByTestId("settings-nav-providers").click();
    const card = page.getByTestId("provider-anthropic");
    await expect(card).toContainText("first@example.com", { timeout: 30_000 });

    // 选账号：每行按 omp 返回写 disconnectLabel，manage 链接按 omp 返回的 label / url 展示。
    await card.getByTestId("provider-signout-anthropic").click();
    const flow = page.getByTestId("provider-flow-anthropic");
    await expect(flow).toBeVisible();
    await expect(flow).toContainText("断开 provider 账号");
    await expect(flow.getByTestId("account-manage-1")).toHaveText("管理访问");
    await flow.getByTestId("account-manage-1").click();
    await expect
      .poll(() =>
        app.evaluate(() => {
          const state = globalThis as unknown as { opened: string[] };
          return state.opened;
        }),
      )
      .toEqual(["https://provider.example/manage"]);

    // 带警告返回：本机凭据已删，但 provider 撤销失败且仍有凭据来源；不当成完整成功，也不自动关闭。
    await flow.getByRole("button", { name: /first@example\.com/ }).click();
    const result = flow.getByTestId("logout-result");
    await expect(result).toBeVisible();
    await expect(result.getByTestId("logout-local-removed")).toContainText("已删除本机保存的凭据");
    await expect(result.getByTestId("logout-signout-error")).toContainText("The host did not confirm revocation");
    await expect(result.getByTestId("logout-remaining-source")).toContainText("env: ANTHROPIC_API_KEY");
    await expect(result.getByTestId("logout-manage")).toHaveText("管理访问");
    await result.getByTestId("logout-manage").click();
    await expect
      .poll(() =>
        app.evaluate(() => {
          const state = globalThis as unknown as { opened: string[] };
          return state.opened;
        }),
      )
      .toEqual(["https://provider.example/manage", "https://provider.example/manage"]);
    await expect
      .poll(() =>
        app.evaluate(() => {
          const state = globalThis as unknown as { logoutCalls: unknown[][] };
          return state.logoutCalls;
        }),
      )
      .toEqual([["anthropic", 1]]);
    await page.getByTestId("provider-logout-result-close").click();
    await expect(flow).toHaveCount(0);

    // RPC 抛错：显示失败原因和重试，不当作成功。
    await app.evaluate(() => {
      const state = globalThis as unknown as { logoutMode: string };
      state.logoutMode = "throw";
    });
    await card.getByTestId("provider-signout-anthropic").click();
    await expect(flow).toBeVisible();
    await flow.getByRole("button", { name: /first@example\.com/ }).click();
    await expect(flow.getByRole("alert")).toContainText("rpc logout failed");
    await expect(flow.getByRole("button", { name: "重试" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(flow).toHaveCount(0);

    // 完整成功：关闭对话框并刷新账号列表，剩下的账号出现在卡片上。
    await app.evaluate(() => {
      const state = globalThis as unknown as { logoutMode: string };
      state.logoutMode = "success";
    });
    await card.getByTestId("provider-signout-anthropic").click();
    await expect(flow).toBeVisible();
    await flow.getByRole("button", { name: /first@example\.com/ }).click();
    await expect(flow).toHaveCount(0);
    await expect(card).toContainText("second@example.com");
    await expect(card).not.toContainText("first@example.com");
    await expect
      .poll(() =>
        app.evaluate(() => {
          const state = globalThis as unknown as { logoutCalls: unknown[][] };
          return state.logoutCalls;
        }),
      )
      .toEqual([
        ["anthropic", 1],
        ["anthropic", 1],
        ["anthropic", 1],
      ]);
  } finally {
    await launched.close();
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("单个账号的卡片：disconnectLabel 作退出动作名，带警告返回保留结果，完整成功后刷新列表", async () => {
  const { launched, agentDir } = await launchSettings();
  try {
    const { page, app } = launched;
    await app.evaluate(({ ipcMain }) => {
      const state = globalThis as unknown as {
        logoutMode: "warning" | "success";
        logoutCalls: unknown[][];
        accounts: unknown[];
      };
      state.logoutMode = "warning";
      state.logoutCalls = [];
      state.accounts = [
        {
          credentialId: 1,
          provider: "anthropic",
          label: "first@example.com",
          detail: "Connected",
          type: "oauth",
          active: true,
          connection: {
            disconnectLabel: "断开 provider 账号",
            manage: { label: "管理访问", url: "https://provider.example/manage" },
          },
        },
      ];
      ipcMain.removeHandler("studio:listLoginProviders");
      ipcMain.handle("studio:listLoginProviders", () => [
        {
          id: "anthropic",
          name: "Anthropic (Claude Pro/Max)",
          available: true,
          authenticated: state.accounts.length > 0,
        },
      ]);
      ipcMain.removeHandler("studio:listAccounts");
      ipcMain.handle("studio:listAccounts", (_event, providerId: string) =>
        providerId === "anthropic" ? state.accounts : [],
      );
      ipcMain.removeHandler("studio:logout");
      ipcMain.handle("studio:logout", (_event, ...args: unknown[]) => {
        state.logoutCalls.push(args);
        if (state.logoutMode === "warning") {
          return {
            signOutError: "The host did not confirm revocation",
            remainingSource: "env: ANTHROPIC_API_KEY",
          };
        }
        return {};
      });
    });
    await app.evaluate(({ shell }) => {
      const state = globalThis as unknown as { opened: string[] };
      state.opened = [];
      shell.openExternal = (url: string) => {
        state.opened.push(url);
        return Promise.resolve();
      };
    });

    await setLocaleTheme(page, "zh-CN", "light");
    await page.getByTestId("settings-nav-providers").click();
    const card = page.getByTestId("provider-anthropic");
    await expect(card).toContainText("first@example.com", { timeout: 30_000 });
    await expect(card.getByTestId("provider-signout-anthropic")).toHaveAccessibleName("断开 provider 账号");
    await expect(card.getByTestId("provider-manage-anthropic")).toHaveText("管理访问");
    await card.getByTestId("provider-manage-anthropic").click();
    await expect
      .poll(() =>
        app.evaluate(() => {
          const state = globalThis as unknown as { opened: string[] };
          return state.opened;
        }),
      )
      .toEqual(["https://provider.example/manage"]);

    // 单个账号直接退出：带警告时弹出结果，不显示为完整成功。
    await card.getByTestId("provider-signout-anthropic").click();
    const result = page.getByTestId("provider-logout-result-anthropic");
    await expect(result).toBeVisible();
    await expect(result.getByTestId("logout-local-removed")).toContainText("已删除本机保存的凭据");
    await expect(result.getByTestId("logout-signout-error")).toContainText("The host did not confirm revocation");
    await expect(result.getByTestId("logout-remaining-source")).toContainText("env: ANTHROPIC_API_KEY");
    await result.getByTestId("logout-manage").click();
    await expect
      .poll(() =>
        app.evaluate(() => {
          const state = globalThis as unknown as { opened: string[] };
          return state.opened;
        }),
      )
      .toEqual(["https://provider.example/manage", "https://provider.example/manage"]);
    await page.getByTestId("provider-logout-result-close").click();
    await expect(result).toHaveCount(0);

    // 完整成功：刷新列表，凭据清空后卡片消失。
    await app.evaluate(() => {
      const state = globalThis as unknown as { logoutMode: string; accounts: unknown[] };
      state.logoutMode = "success";
      state.accounts = [];
    });
    await card.getByTestId("provider-signout-anthropic").click();
    await expect(card).toHaveCount(0);
    await expect
      .poll(() =>
        app.evaluate(() => {
          const state = globalThis as unknown as { logoutCalls: unknown[][] };
          return state.logoutCalls;
        }),
      )
      .toEqual([
        ["anthropic", 1],
        ["anthropic", 1],
      ]);
  } finally {
    await launched.close();
    await rm(agentDir, { recursive: true, force: true });
  }
});
