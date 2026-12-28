---
trigger: always_on
---

# AiHub-T3 发布与打包规则（本地优先）

- **能本地打包就一定本地打包**：在 Mac mini 上发布 `AiHub-T3` 版本时，凡本机工具链支持的平台（macOS `arm64`、iOS `sideload` IPA + `appsource.json`、Android `arm64-v8a` APK）一律在本地构建并直接通过 `node scripts/publish-aihub-release.ts` 发布，不提交给排队久、性能弱的 GitHub Actions macOS/Android Runner。
- **仅 Linux 交叉目标走 CI**：只手动派发 `.github/workflows/aihub-release.yml` 的 `platforms=linux`（产出 Linux `x64`/`arm64` AppImage、`.deb`、`latest-linux*.yml` 与 Headless CLI 归档）。若创建 Release Tag 时自动触发了全平台 `push: tags` workflow，应主动取消该重复运行。
- **覆盖升级一致性**：
  - 每次本地构建移动端时，`T3CODE_MOBILE_BUILD_NUMBER` 必须严格大于上一个已发布版本的 `versionCode` / `CFBundleVersion`（例如取 `max(上次 buildNumber, 最新 workflow run_number) + 1`）。
  - Android 在未配置自定义 `AIHUB_ANDROID_KEYSTORE_*` 时，本地与 CI 均使用 Expo 模板固定的 `android/app/debug.keystore`（SHA-256 一致），可直接覆盖安装；如未来启用正式签名密钥，本地与 CI 必须共用同一 keystore。
  - macOS 打包如在运行中的 `/Applications/AiHub-T3.app` 会话内执行，切勿关闭或用 `upgrade:local` 覆盖当前宿主进程。
