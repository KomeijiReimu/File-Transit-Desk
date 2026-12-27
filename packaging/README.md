# 构建与发行

常规安装见[下载和使用](../README.md#下载和使用)。维护者从同一提交构建桌面程序、Android 安装包和服务器镜像。三者都内嵌来自 `frontend/dist` 的网页。

## 选择构建产物

| 使用场景 | Actions 工件 | 运行方式与数据 |
| --- | --- | --- |
| Windows x64 | `desktop-windows-amd64` | 解压内层 ZIP。控制中心使用 WebView2，不可用时尝试独立的 Edge 窗口。支持托盘、登录时启动、文件右键分享和启动通知。 |
| macOS Apple Silicon / Intel | `desktop-darwin-arm64` / `desktop-darwin-amd64` | 打开 DMG，复制 `.app`。控制中心使用 WKWebView，系统选择器用 `osascript`。 |
| Linux x64 / arm64 | `desktop-linux-amd64` / `desktop-linux-arm64` | 解压 tar.gz。使用 Ubuntu 24.04 的原生 CGO 工具链，依赖 glibc。旧系统或 musl 环境可选容器。 |
| Android 8.0+ arm64 | `android-apk` | 安装 `FileTransitDesk-Android-arm64-debug.apk`。导入和接收的副本在应用私有目录内，卸载前先导出。 |
| Linux 单容器 | `server-amd64` / `server-arm64` | 用 `docker load` 加载内层 `.tar.gz`。容器以 `10001:10001` 运行，配置和持久数据放在 `/data`。 |

桌面程序在首次启动时确认数据位置。免密或访问密码共享的链接和回执只在本次运行期间有效，文件保留在磁盘。账号登录使用独立的持久数据库。桌面启动器的 `-no-open` 会在终端输出一次性本机控制链接，请勿转发或写入日志。服务器使用[初始化和常驻命令](../README.md#无桌面环境)。

## 从同一提交获取安装包

推送 `candidate/**` 分支会运行五种桌面构建、两个 Linux 容器构建、Android arm64 构建与 API 35 x86_64 模拟器、浏览器流程、[同机基准和短时断线恢复](../tests/performance/README.md)。默认分支也会生成全套桌面包。Windows ARM64 需在 **Packages** 手动勾选 `windows_arm64` 或设置仓库变量 `ENABLE_WINDOWS_ARM64=true`，要求原生 Windows ARM64 runner 和对应的 MinGW 工具链。

在仓库根目录用已登录的 GitHub CLI 选择提交，分别记录 **Packages** 和 **Android** 的运行 ID。确认两条记录的 `headSha` 相同且运行成功。

```bash
gh run list --workflow packages.yml --limit 8 --json databaseId,headSha,conclusion
gh run list --workflow android.yml --limit 8 --json databaseId,headSha,conclusion
read -r -p 'Packages run ID: ' packages
read -r -p 'Android run ID: ' android
gh run download "$packages" -n desktop-linux-amd64 -D downloads/linux
gh run download "$android" -n android-apk -D downloads/android
(cd downloads/linux && sha256sum -c FileTransitDesk-Linux-x64.tar.gz.sha256)
```

与桌面归档一同下载的 `.version` 文件记录程序返回的版本号、正式签名状态和归档摘要。分支版本为 `dev-` 加提交 SHA 的前 12 位。桌面工件保留 7 天，单容器镜像保留 3 天。正式版本下载后用同一发行页的 `SHA256SUMS` 核对文件；Windows 可用 `Get-FileHash -Algorithm SHA256 文件名`。

## 运行单容器服务器

以下示例使用上一步选择的 `packages` 运行 ID。arm64 请将 `arch` 改为 `arm64`。在仓库根目录执行，命令会新建 `ftd-data` 目录。生成管理员配置需要 Python 3 和 Go，密码通过终端输入。示例只开放本机端口，使用账号 `admin` 登录。

```bash
set -e
umask 077
arch=amd64
gh run download "$packages" -n "server-$arch" -D downloads/server
(cd downloads/server && sha256sum -c "server-$arch.tar.gz.sha256" && docker load -i "server-$arch.tar.gz")
mkdir ftd-data
mkdir ftd-data/data ftd-data/uploads
python3 scripts/hash-admin-password.py --format bootstrap > ftd-data/config.yaml
sed -e 's/^  totp_enabled: true$/  totp_enabled: false/' -e 's/^  static_dir: .*/  static_dir: ""/' \
  backend/settings.example.yaml > ftd-data/settings.yaml
sudo chown -R 10001:10001 ftd-data
docker run -d --name file-transit-desk --restart unless-stopped --stop-timeout 86400 \
  -p 127.0.0.1:17878:17878 -v "$PWD/ftd-data:/data" "file-transit-desk:$arch"
curl -fsS --retry 12 --retry-connrefused --retry-delay 1 http://127.0.0.1:17878/api/health/ready
```

`/data/config.yaml` 和 `/data/settings.yaml` 由同一目录挂载，默认数据库位于 `/data/data/filetrans.db`，共享目录为 `/data/uploads`。保留整个数据目录，替换镜像前先停止服务并备份。使用 Nginx 和独立前后端容器时，按 [Compose 说明](../README.md#docker-compose) 配置 `/app/config` 和可信代理，挂载位置与这个单镜像不同。

## 发行检查

1. 选择通过候选流程的提交。核对 **CI** 的 Go、race、前端类型和构建结果，查看 **Browser regression and visual review** 的 `report.json`、明暗主题截图和离线示例录屏。录屏中的二维码仅用于展示。
2. **Packages** 在各平台执行实际程序，检查首次启动、本机授权、共享隔离、SQLite、上传、下载、重启和 Range，再从最终归档读取版本。Linux 另检查非 root 镜像的就绪接口和内嵌 Web。检查每种目标都有对应工件。
3. **Android** 的 arm64 任务构建调试和发行 APK，检查 ABI、ELF 和 16 KiB 对齐。`emulator` 任务检查五轮启停和传输，结果保存在 `android-emulator`。正式分发前在 arm64 手机上从系统分享菜单导入文件，用另一台设备扫码收发并比对内容；检查锁屏、切网、撤销局域网权限、通知停止、存储不足和重新打开后的收件箱。调试签名不用于正式发行。
4. 在 GitHub Rulesets 中保护 `v*` 标签，限制创建、修改和删除权限。以下环境只允许受保护的发行标签，签名材料存入环境 Secrets，预先离线备份 Android 长期签名密钥。

| 用途 | 环境与开关 | Secrets 或权限 |
| --- | --- | --- |
| Windows Authenticode 与时间戳 | `desktop-signing`，`WINDOWS_SIGN=true` | `WINDOWS_PFX_BASE64`、`WINDOWS_PFX_PASSWORD` |
| macOS Developer ID 与公证 | `desktop-signing`，`MACOS_SIGN=true` | `MACOS_P12_BASE64`、`MACOS_P12_PASSWORD`、`APPLE_TEAM_ID`、`APPLE_ID`、`APPLE_APP_PASSWORD` |
| Android 正式签名 | `android-signing` | `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` |
| GHCR 双架构镜像 | `container-release`，`PUBLISH_GHCR=true` | 作业的 `GITHUB_TOKEN` 需要 `packages: write` |

推送受保护的 `v` 版本标签（如 `v2.0.0`）触发 [Draft release](../.github/workflows/release.yml)。开启 GHCR 时，该任务会在创建草稿前发布版本镜像。Windows 签名开关关闭时生成未签名程序，macOS 关闭时使用临时签名、不公证；启用后签名失败会阻止打包。

Android 正式版沿用 `v2.0.0` 的发行密钥，包名为 `desk.transit`。签名证书 SHA-256 为 `14f9c1b4b24d0dc8e776a218934213a7c633f2e6e234a743a54295897237fe0a`。签名材料不全或证书不匹配时，发行流程会停止。公开发布前，确认 APK 的 `versionCode` 高于上一正式版，并核对草稿中的提交、签名状态、校验和及下载项。
