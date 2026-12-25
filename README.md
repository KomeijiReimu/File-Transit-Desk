# <img src="frontend/public/workbench-mark.svg" width="36" alt=""> 文件传输台 · File Transit Desk

在电脑或 Android 手机上开启共享，其他设备扫码或用浏览器打开链接就能收发文件。临时传文件用「快速共享」；需要多人登录、浏览目录和管理权限时，在电脑上选「长期服务」。

## 下载和使用

[发行版本](https://github.com/KomeijiReimu/File-Transit-Desk/releases) · [桌面构建](https://github.com/KomeijiReimu/File-Transit-Desk/actions/workflows/packages.yml) · [Android 构建](https://github.com/KomeijiReimu/File-Transit-Desk/actions/workflows/android.yml)

| 开启共享的设备 | 使用方式 |
| --- | --- |
| Windows x64 | 解压 ZIP，双击 `FileTransitDesk.exe`。可从托盘重新打开控制中心。 |
| macOS Apple Silicon / Intel | 打开对应的 arm64 / x64 DMG，将应用拖入「应用程序」。 |
| Linux x64 / arm64 | 解压 `.tar.gz`，运行 `./FileTransitDesk`。图形环境用 `xdg-open` 打开控制中心。文件选择器使用 Zenity 或 KDialog，也可直接输入绝对路径。 |
| Android 8.0 及以上、arm64 | 安装 APK，从系统分享菜单导入文件，或在应用内选择文件。 |
| NAS / 服务器 | 使用 [命令行初始化](#无桌面环境) 或 [Docker Compose](#docker-compose)。 |

试用开发版时，登录 GitHub，在对应 Actions 运行页的 **Artifacts** 下载 `desktop-系统-架构` 或 `android-apk`，解压外层 ZIP。Android 调试包和不同签名的安装包不能互相覆盖。卸载前先导出收件箱的文件。

### 在电脑和手机间传文件

1. 让两台设备接入同一个可信网络。在电脑上打开「快速共享」。要发送文件，点「添加」→「单文件」→「浏览…」；要接收文件，选中收件箱或添加一个接收目录。访客只能往目录里上传，看不到里面的文件。
2. 将「监听 IP」从仅本机的 `127.0.0.1` 切换到当前网络的 IP，点击「保存并启动」。选择全部 IPv4 网卡时，还需选择对方能访问的地址并生成链接。
3. 对方扫码或打开复制的链接。每个链接对应一项内容；拿到链接的人都能使用。切换选择或生成新链接不会撤销此前的链接。传完后点击「停止共享」关闭入口，已开始的传输可继续完成。

**由 Android 手机开启共享**：先在「网络设置」选择局域网 IP。要发送文件，先点「导入文件」或从其他应用分享给文件传输台，确认后会在应用内保存副本。点「启动服务」，再选「生成下载链接」或「生成收件链接」。收到的文件可在「收件箱」中导出。通知栏可以停止服务；系统可能限制后台服务时长，长时间传输请保持应用在前台。

扫码连不上时，检查两台设备是否能互访、系统防火墙是否允许所选端口。主控地址只用于本机管理，对外发送的是共享面板中的链接。局域网直连使用 HTTP，公网部署请配置 [HTTPS](#https-与反向代理)。

### 长期服务

停止共享，切换到「长期服务」。在「服务设置」中设置管理员账号和密码，按需启用共用访客账号 `guest`。添加共享位置并设置上传、下载权限，启动后点「打开管理」登录。个人账号可自行改密，共用访客密码由管理员管理。桌面版默认关闭注册和临时码登录。控制中心与对外服务分开运行，端口被占用时可直接修改后重试。

关闭控制中心窗口会保留进程。再次运行程序可重开窗口；完全结束请用「退出程序」。默认数据目录为 Windows 的 `%AppData%\FileTransitDesk`、macOS 的 `~/Library/Application Support/FileTransitDesk`，或 Linux 的 `$XDG_CONFIG_HOME/FileTransitDesk`（默认 `~/.config/FileTransitDesk`）。其中 `private` 存储配置和长期服务数据库，`inbox` 和 `server-inbox` 是两个模式各自的收件箱，拖入的文件副本保存在 `outbox`。

### 无桌面环境

在有写入权限的目录解压 Linux 包，用同一账户和数据目录执行：

```bash
./FileTransitDesk -data "$HOME/ftd" -init
./FileTransitDesk -data "$HOME/ftd" -serve
```

在交互式终端按提示输入监听 IP 和管理员账号。密码至少 12 个字符，包含字母、数字、符号中的至少两类，且不能与账号相同。核对共享位置后输入 `yes` 保存。用浏览器打开 `http://服务器地址:17878` 登录管理共享位置。默认的 `127.0.0.1` 只接受服务器本机连接。`-init` 会设置新的管理员密码，日常启动只运行第二条命令。

## 功能

- 普通用户使用账号密码或 TOTP 临时码登录。
- 支持自助注册、管理员审批，以及用户启停、密码重置和删除。
- 目录浏览、拖拽上传、队列重试、HTTP Range 下载续传。
- 临时上传和下载链接，可限制有效期、使用次数及上传容量。
- 管理员维护共享位置、上传规则，查看传输和访问记录。
- 全局纯文本聊天室，支持撤回及管理员删除。

后端使用 Go、Fiber 和 SQLite；前端使用 Vue 3、TypeScript、Vite 和 Bun。

## 从源码运行

构建内嵌网页的桌面程序需要 Go、CGO 所用的本机 C 编译器和 Bun。从干净的源码目录执行：

```bash
cd frontend
bun install --frozen-lockfile
bun run build
mkdir -p ../backend/web/dist
cp -R dist/. ../backend/web/dist/
cd ../backend
CGO_ENABLED=1 go build -tags embedweb -o FileTransitDesk ./cmd/desktop
./FileTransitDesk
```

以下步骤用于单独运行开发服务器和前端，或维护既有 YAML 部署。

环境：Go、Bun、Python 3；Unix 一键启动还需要 curl，Windows 一键启动需要 PowerShell 7。版本要求见 `backend/go.mod` 和 `frontend/package.json`。

### 1. 准备配置

```bash
cp backend/config.example.yaml backend/config.yaml
cp backend/settings.example.yaml backend/settings.yaml
```

`config.yaml` 只保存管理员身份：

```yaml
admin:
  username: admin
  password_hash: "填写生成的 Argon2id 摘要"
```

从仓库根目录生成管理员密码摘要：

```bash
python3 scripts/hash-admin-password.py --format bootstrap
```

工具隐藏输入并要求确认。将输出填入 `backend/config.yaml`。自动化调用通过受保护的标准输入提供密码，不要将密码写进命令行参数。

`settings.yaml` 保存服务、共享资源、注册策略和传输限制。新模板默认同时启用账号登录和 TOTP 动态验证码登录（`accounts.totp_enabled: true`）。首次启动前生成独立密钥，填入 `settings.yaml` 的 `auth.totp_secret` 并导入手机验证器；已有配置的显式临时码设置保持不变：

```bash
python3 scripts/generate-totp-secret.py
```

默认单文件、单次上传请求及每个上传分享的累计额度均为 100 GiB（102400 MiB）；已有显式限制保持不变。

### 2. 启动

Linux / macOS：

```bash
./scripts/dev.sh
```

Windows PowerShell：

```powershell
pwsh -File scripts/dev.ps1
```

也可以从其他工作目录通过脚本的完整路径调用。首次缺少配置时，脚本生成模板并退出；填写管理员凭据及 TOTP 密钥后再次运行，其他设置可按需调整。

默认入口：

| 服务 | 地址 |
| --- | --- |
| 前端 | `http://localhost:5173` |
| 后端 | `http://localhost:17878` |

脚本会安装缺失的前端依赖、构建并启动后端，再启动 Vite。启动失败会返回非零状态并显示日志位置。

### 修改开发端口

一键脚本用 `-dev-port` 同步设置后端监听、代理和直传端口（默认 `17878`）。单独运行 `cmd/server` 时使用 `settings.yaml` 的 `server.port`。

```bash
BACKEND_PORT=9000 FRONTEND_PORT=5174 ./scripts/dev.sh
```

```powershell
pwsh -File scripts/dev.ps1 -BackendPort 9000 -FrontendPort 5174
```

相对 `BACKEND_CONFIG` 路径以仓库根目录为基准：

```bash
BACKEND_CONFIG=backend/config.local.yaml ./scripts/dev.sh
```

新格式配置内的相对路径以管理员配置文件所在目录为基准。配套的 `settings.yaml` 放在同一目录。

### 分别启动

```bash
cd backend
go run ./cmd/server -config config.yaml -dev -dev-frontend-port 5173
```

```bash
cd frontend
bun install --frozen-lockfile
bun run dev
```

开发模式通过显式 `-dev` 启用。Vite 代理 `/api` 和 `/t`；一键脚本默认让大文件传输按页面主机名直连后端端口。固定传输地址可通过 `FRONTEND_TRANSFER_ORIGIN` 设置，配置错误会直接显示连接失败。

## 账号与共享位置

注册默认需要管理员批准；管理员可在配置页调整注册和临时码登录策略。普通账号使用同一组已开放资源，管理员拥有用户、资源、分享、传输与审计管理权限。

管理员文件选择器默认浏览服务进程可访问的位置。Windows 独立服务器 `cmd/server` 支持盘符和输入 UNC 路径；桌面程序只允许共享本机路径。使用 `file_picker.mode: restricted` 时，浏览和选择仅限 `file_picker.roots`。普通用户和公开分享始终受已发布资源的根目录与权限限制。

服务账户必须对目标路径具有相应读写权限。Windows 服务看不到的映射盘、未授权的网络共享，以及未挂载进容器的宿主机目录，不能通过网页访问。

禁用、删除账号或修改其密码会撤销登录态及后续传输授权；已通过准入的传输允许完成，新的下载和 Range 请求需要重新授权。临时码是独立的访客入口，关闭账号不会撤销共享临时码。

## 配置与升级

| 文件 | 内容 |
| --- | --- |
| `config.yaml` | 管理员用户名、密码摘要 |
| `settings.yaml` | 服务与数据库路径、共享资源、认证策略、上传下载规则等 |

新版本使用程序默认值补充缺省字段，保留明确配置的零值和布尔值。在线设置只更新所属字段，不将管理员凭据混入服务设置。

### 迁移旧单文件配置

旧格式仍可读取；在线修改前先停止服务并迁移：

```bash
cd backend
go run ./cmd/server -config config.yaml -migrate-config
```

迁移保留旧文件备份，验证服务设置后再发布新的管理员文件。已有 `settings.yaml` 冲突时会停止并保留现场；重复迁移不会覆盖用户修改。只有旧 SHA-256 摘要的配置，需先在旧文件的 `auth.admin.password_hash` 填入有效 Argon2id 摘要。

升级前停止服务并等传输结束。桌面版和 `-serve` 备份整个数据目录；独立服务器备份两份配置和 SQLite 数据库。另行备份外部共享文件。回滚时恢复匹配的程序、数据库和配置，注意保留升级后新收到的文件。

完整配置项见 [`backend/settings.example.yaml`](backend/settings.example.yaml)。

## 部署

### Docker Compose

```bash
cd backend
mkdir -p config data uploads
cp config.example.yaml config/config.yaml
cp settings.example.yaml config/settings.yaml
```

填写管理员凭据及 `config/settings.yaml` 的 `auth.totp_secret`。将 `database.path` 改为 `/app/data/filetrans.db`，默认目录 `storage.dirs` 中的 `path` 改为 `/app/uploads`。在已有的 `server` 段中设置内置 Nginx 的固定地址：

```yaml
server:
  host: "0.0.0.0"
  port: 17878
  trust_proxy_headers: true
  trusted_proxy_cidrs: ["172.28.0.10/32"]
```

首次部署时，让容器用户能写入这三个目录。在 Linux 上使用默认 Docker 权限映射时，可在 `backend` 目录执行以下命令。`chown` 只用于本次新建的目录和两份配置：

```bash
docker compose -f docker-compose.example.yml build
docker compose -f docker-compose.example.yml run --rm --no-deps -T --user 0:0 --entrypoint sh backend -ec '
  chown filetrans:filetrans /app/config /app/config/config.yaml /app/config/settings.yaml /app/data /app/uploads
  chmod 700 /app/config /app/data /app/uploads
  chmod 600 /app/config/config.yaml /app/config/settings.yaml'
docker compose -f docker-compose.example.yml up -d
```

默认访问 `http://服务器地址:17878`。前端 nginx 代理后端，上传请求上限为 100 GiB，并关闭请求体缓冲。

配置目录整体挂载到 `/app/config`，以支持原子保存。容器以非 root 用户运行，配置、数据库及上传目录需具有相应权限。新增宿主机共享目录时，将该目录挂载进后端容器后再选择容器内路径。

### 后端托管前端

```bash
cd frontend
bun install --frozen-lockfile
bun run build
cd ../backend
go run ./cmd/server -config config.yaml
```

在 `settings.yaml` 中将 `web.static_dir` 指向 `../frontend/dist`，后端会托管前端并处理 SPA 路由回退。

### HTTPS 与反向代理

- HTTPS 部署启用 `auth.cookie_secure`。
- 跨域来源通过 `cors.allow_origins` 精确配置。
- 采用代理地址头时，启用 `server.trust_proxy_headers`，并在 `trusted_proxy_cidrs` 填写实际代理地址范围，优先单个 `/32` 或 `/128`。
- 入口代理覆盖来自客户端的转发头，后端端口限制为仅可信代理可访问。
- 上传代理关闭请求体缓冲；读写超时按持续无数据进展的空闲时间设置。
- `/t/` 链接和下载票据属于访问凭据，外部代理、CDN 和 WAF 日志应脱敏。内置 nginx 已脱敏分享路径并省略查询参数。

## 长时间传输

登录后在站内切换页面，上传队列会继续运行。请保持当前标签页打开；刷新、关闭或浏览器回收页面会丢失未发送的队列。暂时无法确认上传结果时，先在任务中重新查询，或请接收方核对文件，再决定是否重传。

默认登录有效期为 24 小时，连续 2 小时没有操作会退出登录；后台轮询和上传进度不会延长会话。登录过期不打断已授权传输，下载票据有效期内可继续 Range 续传。

公开下载链接在兑换下载票据时消耗一次次数，后续 Range 不重复扣次。下载保留快速发送路径；管理页面展示活跃连接，不将未知下载进度显示为精确百分比。管理员可取消上传；下载不提供可靠的取消能力。

`/api/health/live` 为存活检查，`/api/health/ready` 为就绪检查。停止信号先停止接收新业务，再等待已准入传输。Compose 的 `stop_grace_period: 24h` 是容器最终强杀上限，需覆盖部署允许的最长传输窗口。

## 开发验证

```bash
cd backend
go test ./...
go test -race ./...
go vet ./...
go build ./cmd/server
```

```bash
cd frontend
bun run test
bun run typecheck
bun run build
```

前端测试使用 Vitest。参阅[后端接口与配置](backend/README.md)、[前端开发](frontend/README.md)、[远程基准与长连接测试](tests/performance/README.md)及[构建与发行](packaging/README.md)。

## 许可证

[AGPL-3.0-or-later](LICENSE)。通过网络提供修改后的服务时，须按许可证要求向用户提供对应源码。
