# 发版最简操作路径（比如 0.14.2）

现在你已经有 GitHub 云端三平台打包了，不用在本地拼 Windows 机器，按这个顺序走就行：

1. 平时改完代码直接 `git push origin main` → GitHub 自动在 Windows / Linux / Mac 上跑测试和冒烟（免费，公开仓库不花钱），Mac 任务可能要排一会队。
2. 确认要发 `0.14.2` 时，在 `main` 上做一个发版提交：
   - `package.json`（和 `package-lock.json`）版本号改成 `0.14.2`；
   - 两份 CHANGELOG 的 `## [未发布]` 改成 `## [0.14.2] - 当天日期`（下头留新的空 `## [未发布]`）。
3. 提交后打 tag 一起推：

   ```bash
   git push origin main
   git tag -a v0.14.2 -m "v0.14.2"
   git push origin v0.14.2
   ```

4. 推完 tag，GitHub 的 `mac`、`linux`、`windows` 三个 workflow 会自动并行跑，都绿了会自动在同一个 Release `v0.14.2` 下传齐：
   - Windows：`omp-studio-0.14.2-setup.exe` + `latest.yml`（Windows 应用内检查更新靠它）
   - Mac：`omp-studio-0.14.2-arm64.dmg`（苹果芯片）和 `omp-studio-0.14.2.dmg`（Intel）
   - Linux：`omp-studio-0.14.2-x86_64.AppImage` + `latest-linux.yml`（Linux 应用内检查更新靠它）
