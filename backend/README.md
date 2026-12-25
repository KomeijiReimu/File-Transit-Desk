# File Trans Backend

文件传输后端，基于 Go、Fiber、SQLite。功能包括账号注册与密码登录、TOTP 登录、用户管理、HttpOnly Cookie 会话、受控文件传输、临时分享、全局聊天室、审计和静态前端托管。Go 版本见 `go.mod`。

## 快速运行

从仓库根目录一键启动前后端：

```bash
./scripts/dev.sh
```

Windows PowerShell：

```powershell
pwsh -File scripts/dev.ps1
```

脚本读取管理员文件 `backend/config.yaml` 及同目录的 `settings.yaml`，显式传入 `-dev`、`-dev-port` 和 `-dev-frontend-port`，默认端口分别为后端 `17878`、前端 `5173`。直接运行 `cmd/server` 默认为生产模式，读取 `server.port`。内嵌 Web 的桌面程序和无桌面初始化见[下载和使用](../README.md#下载和使用)。
启动失败时，脚本显示失败阶段和诊断目录。请查看其中的后端日志，并按错误检查管理员配置或 `settings.yaml`。服务设置的 `file_picker` 与 `storage` 同级。

如只运行后端：

```bash
cd backend
cp config.example.yaml config.yaml
cp settings.example.yaml settings.yaml
# 在 config.yaml 填写管理员用户名及密码摘要，在 settings.yaml 填写独立 auth.totp_secret 并配置服务
go run ./cmd/server -config config.yaml
```

仓库提交了 `go.sum` 用于依赖校验；如调整依赖，请重新执行 `go mod tidy`。

## 安全默认值

- `config.example.yaml` 是管理员身份模板，密码摘要需填写有效的 Argon2id PHC；服务设置模板为 `settings.example.yaml`。
- `auth.dev_allow_fixed_code` 默认是 `false`。只有显式设置为 `true`、`auth.totp_secret` 为空且以 `-dev` 启动时，才允许开发验证码 `000000`。
- 动态验证码登录默认开启（`accounts.totp_enabled: true`），首次启动前须从仓库根目录运行 `python3 scripts/generate-totp-secret.py`，将独立密钥填入 `settings.yaml` 的 `auth.totp_secret` 并导入手机验证器。密钥必须是有效且长度足够的 Base32；显式关闭此登录方式时可留空。示例占位符、无效的非空密钥和危险 CORS 通配符会被拒绝。
- 登录接口带有内存级失败限速：同一来源短时间内多次失败会被临时拒绝，降低 TOTP 在线猜测风险。
- 普通账号与 TOTP 登录角色为 `user`，可访问开放资源与聊天室；用户管理、临时令牌、管理员聊天视图和审计只允许 `admin` 访问。
- 管理员通过独立接口登录，优先使用 Argon2id PHC；旧 SHA-256 配置仅保留迁移兼容。用户名使用固定长度常量时间比较，错误用户名也会执行密码验证。
- Cookie 使用 `HttpOnly`、`SameSite=Lax`、`Path=/`，`Secure` 由 `auth.cookie_secure` 控制；HTTPS 部署时应启用。服务端数据库只保存会话 ID 哈希，避免数据库只读泄露时直接复用 Cookie 原值。
- 登录会话默认同时受 86400 秒（24 小时）绝对期限、7200 秒（2 小时）真实活动空闲期限和 30 秒 heartbeat grace 约束。前端只在页面可见且用户真实活动时调用心跳；页面隐藏、静置、普通轮询或长上传本身不会无限续期。已有配置的显式空闲期限保持生效；新格式在 `settings.yaml` 的 `auth.idle_timeout_seconds` 设置，改为 `7200` 并重启后空闲期限为两小时。
- 文件下载使用短期下载票据。票据绑定具体目录、路径、文件大小、修改时间，并会按 `downloads.content_hash_max_mb` 对文件内容写入 SHA-256 哈希；页面会话空闲过期后，已兑换票据的长下载和 HTTP Range 续传仍可继续，但文件被替换后旧票据会失效。
- 管理员撤销或删除公开下载令牌时，会同步清理该令牌已兑换但尚未过期的下载票据，用于应急止血。共享资源路径、类型、权限变更或删除时，会同步撤销相关公开令牌并清理对应目录 ID 的下载票据和上传票据，避免旧授权指向新资源。
- 对 `/api` 下会改变状态的请求，后端会校验非空 `Origin`，降低 Cookie 凭据接口的跨站请求风险。一键开发模式会额外允许同一主机名的前端开发端口来源，用于默认直连传输；生产或不同域名跨域访问仍必须写入 `cors.allow_origins`。
- Vite 开发代理会基于入站 socket 地址覆盖 `X-FileTrans-Dev-Client-IP`、`X-Real-IP` 和 `X-Forwarded-For`，不保留或拼接浏览器伪造值。后端仅在显式 `-dev` 且直接 socket peer 为 loopback 时读取这个单值开发头；该例外只影响客户端地址解析，不会把该 peer 当作可信生产代理，也不会影响 forwarded host/proto、`Origin` 或 CSRF 判断。
- 文件和分享接口使用资源内的相对路径，拒绝绝对路径、NUL 和 `..` 段；已有目标与上传父目录均会检查真实路径，防止符号链接逃逸。管理员文件选择器可使用服务端绝对路径。
- 临时令牌数据库只保存 SHA-256 哈希，明文只在创建响应中返回一次。
- 上传默认不覆盖同名文件，会使用原子创建方式自动追加 `-1`、`-2` 等后缀，避免并发同名上传互相覆盖；登录态和公开分享前端默认走原始字节流上传，后端从连接开始直接读取请求体、写临时文件并更新传输进度。旧的 `multipart/form-data` 上传接口仍兼容保留，但不再是前端默认路径；上传还会校验单次文件数量、单文件大小、请求总量、扩展名白/黑名单，以及上传令牌累计容量。
- 登录态先创建独立上传票据，再通过不依赖 Cookie 的 `upload-raw-by-lease` 传输。票据只保存哈希，绑定账号、目录、路径、文件名、大小、资源授权指纹和期限，且一次性使用。普通会话过期或退出不撤销票据；账号停用、删除、改密或重置密码会撤销尚未开始的上传授权，已准入连接允许完成。资源路径、类型或权限变化后，旧票据失效。前端通过 `Authorization: Bearer` 发送票据，不放入分享链接或页面 URL。所有 `/t/...` 及票据响应设置 `no-store`、`no-referrer`、`noindex`。内置 nginx 脱敏分享路径并忽略查询参数；外部代理日志也需禁止记录票据、Referer 与 Authorization。
- 管理员可查看活跃上传和下载。原始字节流上传显示已接收进度、速度，并支持取消；下载保留快速发送路径，记录响应处理期间的活跃连接，不提供可靠进度、速度或取消。反向代理应关闭上传请求体缓冲，例如 Nginx `proxy_request_buffering off;`，否则后端观测会滞后。
- 上传临时文件写在目标目录内，使用保留名称 `.upload-*.tmp`。上传结束会清理对应临时文件。使用持久数据库时，后台清理只删除已过保留期、能验证本库签名、位置及文件身份并取得独占锁的残留文件。访客服务不扫描目录清理。旧版或无法验证的残留文件需停服后人工核对，不能只按文件名批量删除。
- 普通账号、TOTP 访客和管理员登录后均可使用聊天；公开分享访客不可使用。所有登录用户可见 `sourceIP`，普通响应不包含撤回原文、`authorKey` 或 `deletedBy`；管理员可见撤回原文，并可单删、批删及清空。来源 IP 是后端观察到的地址，受 NAT、VPN、CDN 和代理影响。删除清除应用数据库当前正文，审计不写正文；历史页、WAL、备份和快照需单独处理。

## 配置说明

`config.yaml` 顶层 `admin` 保存管理员用户名和密码摘要，其余设置见 `settings.example.yaml`。新格式的相对路径以管理员文件所在目录为基准。旧单文件配置可继续读取，在线修改前执行 `go run ./cmd/server -config config.yaml -migrate-config`；迁移保留备份并检查目标文件冲突。

- `server.host/port`：监听地址。
- `server.trust_proxy_headers`：是否启用可信代理头；生产默认和直接运行均为 `false`，不会自动信任私网，修改后必须重启。
- `server.trusted_proxy_cidrs`：可信代理 socket 来源 CIDR。启用后必填、最多 64 项；应使用能够表达实际代理 peer 的最小范围，单个固定 IPv4/IPv6 代理优先 `/32` 或 `/128`。配置校验与 resolver 构造都会拒绝 `0.0.0.0/0`、`::/0`，以及 IPv4-mapped `/96` 或更宽、足以覆盖全部 IPv4 的前缀。解析时只剥离链右侧明确可信的代理，非法链回退 `X-Real-IP`，再失败回退 socket remote IP。
- `server.keepalive_idle_timeout_seconds`：HTTP keep-alive 请求之间的空闲超时，默认 120 秒。安全配置摘要只读展示，修改后需要重启；它不是上传、下载或单个请求的总时长，服务端不会设置固定 ReadTimeout/WriteTimeout。
- `database.path`：SQLite 文件路径，启动自动迁移 `sessions`、`tokens`、`download_leases`、`upload_leases`、`chat_messages`、`chat_changes`、聊天同步元数据和 `audit_logs` 等表及索引。
- `auth.totp_secret`：TOTP Base32 secret。
- `auth.dev_allow_fixed_code`：本地开发固定码开关，默认关闭。
- `auth.session_ttl_seconds`：会话绝对最长有效期，默认 86400 秒。
- `auth.idle_timeout_seconds`：真实活动空闲过期时间，默认 7200 秒；隐藏、静置、聊天轮询和长上传本身不会推动续期。已有配置中的显式旧值仍按原值生效，不会自动迁移。
- `auth.idle_grace_seconds`：心跳恢复宽限期，默认 30 秒；普通业务请求不会使用宽限期，只有 `/api/auth/heartbeat` 可在短暂超时后恢复会话。
- `auth.upload_lease_ttl_seconds`：登录态上传票据有效期，默认 1800 秒，必须小于等于 `auth.session_ttl_seconds`。票据只允许使用一次，过期或用过后会被清理。
- `chat.withdraw_window_seconds`：普通用户撤回自己普通用户消息的时间窗口，默认 300 秒。
- `chat.max_message_chars`：解码后正文的 Unicode code point 上限，默认 2000。
- `chat.max_message_bytes`：解码后正文的 UTF-8 字节上限，默认 8192。聊天发送 JSON 的完整原始 HTTP 请求体另有固定 8192 bytes 上限，包含 JSON 语法、空白和 escape，可能先于正文限制触发。
- `chat.retention_days`：按创建时间保留的天数，默认 90 天，与 `max_messages` 先到者生效。
- `chat.max_messages`：保留消息数量上限，默认 50000，与 `retention_days` 先到者生效。
- `chat.cleanup_batch`：每个清理短事务最多删除的消息数量，默认 500；启动阶段会分批追平后才 ready，周期维护在时间预算内连续执行并快速续调度。
- `chat.session_messages_per_minute`：每个登录 session 的发送上限，默认 20 条/分钟。
- `chat.ip_messages_per_minute`：每个可信解析客户端 IP 的发送上限，默认 60 条/分钟。
- `chat.global_messages_per_minute`：单后端实例的发送总上限，默认 300 条/分钟。

聊天三个速率桶同时生效，任一层拒绝都会返回 429 和 `Retry-After`。所有已登录用户收到的普通聊天消息都包含 `sourceIP`；普通响应仍不会返回撤回原文、`authorKey` 或 `deletedBy`。该地址与限速、审计共用同一解析结果，必须依赖可信代理边界的正确部署；不可信来源的转发头会被忽略，NAT/VPN/CDN 也可能改变观察值。旧 SQLite 中已保存的 `127.0.0.1` 不会被猜测、反推或迁移，配置修正只影响新写入的消息和事件。

生产代理必须在不可信入口处覆盖而不是拼接客户端提交的 `X-Forwarded-For`、`X-Real-IP`、`X-Forwarded-Host` 和 `X-Forwarded-Proto`，不使用的转发头应直接删除。多层 CDN/LB/Nginx 必须逐跳定义信任，每一跳只向下一跳传递自己确认过的链；后端端口应由防火墙、容器网络或安全组限制为仅受信代理可访问。示例 Compose 只信任 Nginx 的 `172.28.0.10/32`。代理信任配置只在启动时构造，修改后需重启。
- `auth.cookie_secure`：HTTPS 下启用安全 Cookie。
- `downloads.lease_ttl_seconds`：下载票据默认有效期，点击下载或公开分享下载时兑换。
- `downloads.lease_max_ttl_seconds`：下载票据最大有效期上限，防止误配置过长。
- `downloads.content_hash_max_mb`：下载票据内容哈希阈值。小于等于该大小的文件在创建票据时记录 SHA-256；`0` 表示所有文件都记录内容哈希。
- `downloads.max_concurrent_hashes`：全局并发内容哈希上限，默认 2，范围 1–16。满载时立即返回 503，不占用下载传输连接等待。
- `downloads.verify_hash_on_every_request`：默认 `false`，有内容哈希的 lease 仅在首次使用时复核一次，后续 Range 只复核普通文件身份、大小和 mtime，以避免每段续传都读取完整文件。若服务器目录可能被不可信本地写者修改，可设为 `true`，让每次请求都复核内容哈希。

上述两个下载哈希配置修改后需要重启。首次使用状态持久化在数据库中；并发首次 Range 会合并为一次实际哈希和一次首次使用审计。超过 `content_hash_max_mb` 而未记录内容哈希的大文件仍会在首次成功复核后标记为已使用。
- `config.yaml` 的 `admin.username`：管理员用户名。
- `config.yaml` 的 `admin.password_hash`：管理员密码的 Argon2id PHC。
- 旧格式的 `auth.admin.password_sha256` 仅用于迁移兼容；迁移新格式前需提供有效 Argon2id 摘要。
- `abuse.login.max_concurrent_admin_verifications`：密码计算的共享并发上限，默认 2；`0` 同样使用默认值 2。
- `abuse.login.global_per_minute` 与 IP 失败窗口参数：分别限制 user/admin 单实例登录总速率，并按可信客户端 IP 隔离失败封禁。
- `abuse.creation.*`：限制 token/lease 创建速率、活跃 token 数量和未使用/未过期 lease 数量；所有字段设为 `0` 可单独关闭对应限制。
- `audit.unauthorized_sample_seconds` / `unauthorized_global_per_minute`：仅对认证噪声中的未授权和非管理员 forbidden 按规范客户端 IP 与路由模板采样，默认 60 秒一次并按 action 分别限制为 120 次/分钟；`0` 表示不限制审计写入，而不是关闭审计。CSRF 使用独立 action 全局桶。路径 allowlist、资源策略、登录、配置、token 和 capability 等关键事件始终完整审计。
- `audit.prune_every_writes`：审计 INSERT 累计到该次数后批量按主键阈值清理，默认 100；`0` 表示只在启动或维护任务中显式清理。若自动 prune 失败，触发它的审计事件已经写入，但调用会返回错误并输出不含敏感 detail 的高优先级诊断。
- `abuse.uploads.*`：单实例上传并发准入，分别限制全局、资源、session 和公开 token；达到上限立即拒绝，不等待，也不影响下载。
- `web.static_dir`：前端构建产物目录，存在时自动托管并回退到 `index.html`；不会吞掉 `/api` 与 `/t` 路由。
- `cors.allow_origins`：生产仅允许同源或显式列出的来源，空列表不会自动允许 localhost；配置中禁止使用 `*`。只有通过 `-dev` 显式启动时，才额外允许同一主机名的 `-dev-frontend-port` 来源。
- `storage.upload_max_mb`：单次上传请求总大小限制，同时作为 Fiber 请求体上限；默认 102400 MiB（100 GiB）。
- `storage.upload_max_file_mb`：单个文件大小限制，必须小于等于 `storage.upload_max_mb`；默认 102400 MiB（100 GiB）。
- `storage.min_free_mb` / `storage.min_free_percent`：上传开始前的磁盘保留阈值，两者取较大值；默认 1024 MB / 5%，单项 `0` 表示关闭该阈值。该检查是准入时的磁盘空间快照，不是长期空间 reservation 账本。
- `storage.upload_max_files`：单次 multipart 请求最多允许的文件数量。
- `storage.upload_temp_retention_seconds`：可验证归属的临时文件保留时间，默认 86400 秒。
- `storage.upload_temp_cleanup_max_entries` / `upload_temp_cleanup_max_duration_seconds`：单次后台清理最多扫描的原始目录项和执行秒数，默认 50000 项/5 秒，修改后需重启。启动与资源配置发布只触发后台任务，不同步等待目录扫描；达到预算会记录 `truncated=true`，审计和固定日志不包含真实路径。
- `storage.upload_temp_cleanup_interval_seconds`：临时文件定时清理间隔，默认 3600 秒；启动时会异步触发一次相同的有界清理。
- `storage.directory_list_scan_limit` / `directory_list_max_page_size`：普通目录单请求扫描窗口与显式分页上限，默认 5000/200。超过扫描窗口时返回 `truncated=true`，客户端不会自动拉取目录剩余部分。
- `file_picker.max_scan_entries` / `max_page_size`：管理员 picker 的扫描窗口与分页上限，默认 5000/200。

上述列表边界属于启动配置，修改后需重启。客户端提交的合法正 `pageSize` 超过配置上限时，服务端会安全夹紧，并在响应 `pageSize` 中返回实际值；页 offset 始终按该实际值计算。列表响应通过 `hasMore` 表示当前已扫描集合还有下一页，通过 `truncated` 表示目录在扫描窗口之外仍可能存在条目；`truncated=true` 并不意味着客户端应自动扫描全目录。`scannedEntries` 表示实际纳入处理的原始扫描窗口，始终不超过 `scanLimit`；被过滤的 `.upload-*.tmp` 同样消耗该窗口预算，第 N+1 项仅用于判断是否截断，不计入 `scannedEntries`。
- `storage.allowed_extensions` / `storage.blocked_extensions`：上传扩展名白名单与黑名单；白名单非空时只允许列出的扩展名，黑名单优先拒绝。默认黑名单为空，可由管理员配置管理页按需维护。
- `storage.dirs`：开放目录资源，含 `type: directory`、`allow_download/allow_upload`，可由管理员“配置管理”页维护。
- `storage.shares`：单文件共享资源，含 `type: file`，只允许下载；也可由管理员“配置管理”页维护。
- `file_picker.mode`：默认 `system`，管理员可浏览服务进程可访问的系统位置；`restricted` 限定为 `file_picker.roots`。选择器只提供浏览和选择，文件服务仍受已发布共享资源约束。
- `file_picker.max_page_size` / `file_picker.deny_names` / `file_picker.deny_patterns`：文件选择器分页上限和可选隐藏规则。
- `tokens.default_ttl_seconds`：令牌默认有效期。
- `tokens.max_ttl_seconds`：令牌最长有效期，管理员传入更长的 `expiresAt` 或 `ttlSeconds` 会被夹紧到该上限。
- `tokens.upload_max_mb`：单个上传令牌的累计上传容量；默认 102400 MiB（100 GiB），`0` 表示不限制。
- `audit.retain`：审计日志保留条数。

### 修改端口

后端监听地址由 `settings.yaml` 的 `server` 控制：

```yaml
server:
  host: "0.0.0.0"
  port: 17878
```

把 `port` 改成目标端口后重启服务即可。如果同时使用前端开发服务器，需要让前端代理指向相同端口，例如：

```bash
cd ../frontend
VITE_BACKEND_ORIGIN=http://127.0.0.1:9000 VITE_TRANSFER_PORT=9000 bun run dev
```

Windows 一键脚本可直接指定端口：

```powershell
pwsh -File scripts/dev.ps1 -BackendPort 9000
```

## 生成 TOTP Secret

推荐使用 Base32 secret，例如：

```bash
cd ..
python3 scripts/generate-totp-secret.py
```

脚本默认生成 20 字节随机数并输出无填充 Base32，可直接写入 `auth.totp_secret`。也可以使用任意 TOTP 工具生成后写入配置，并导入手机验证器。

## 生成管理员密码摘要

运行脚本后按提示输入并确认密码，生成新管理员文件使用的配置：

```bash
cd ..
python3 scripts/hash-admin-password.py --format bootstrap
```

脚本通过标准输入将密码传给后端工具。自动化调用通过受保护的标准输入提供密码，不能把密码放入参数或日志。`--format phc` 仅输出 PHC；旧 YAML 与 `legacy-sha256` 格式用于旧配置兼容。回滚须恢复匹配的程序、数据库与配置备份。

## API 契约摘要

所有错误统一返回 JSON：`{"error":"..."}`；需要稳定机器判断时会额外返回 `code`。

### 认证

- `POST /api/auth/login`：普通用户 TOTP 登录，JSON `{ "code": "123456" }`，成功返回 `{ "authenticated": true, "role": "user", "expiresAt": "...", "idleExpiresAt": "..." }` 并写入 Cookie。
- `POST /api/auth/admin-login`：管理员账号登录，JSON `{ "username": "admin", "password": "..." }`，成功后角色为 `admin`。
- `GET /api/auth/options`：公开登录方式及注册策略。
- `POST /api/auth/register`：JSON `{ "username": "...", "password": "...", "displayName": "..." }`，返回 `{ "status": "pending" }` 或 `{ "status": "active" }`，不自动登录。
- `POST /api/auth/account-login`：普通账号密码登录；返回用户 ID、名称、角色和会话绑定。
- `POST /api/auth/change-password`：JSON `{ "currentPassword": "...", "newPassword": "..." }`；成功后撤销该账号全部会话。
- `GET/POST /api/admin/users`：分页查询或创建普通账号。
- `PUT/DELETE /api/admin/users/:id`：修改账号或逻辑删除。
- `POST /api/admin/users/:id/reset-password`：管理员设置新密码。

账号停用、删除或密码变更会撤销其会话、下载票据及未开始上传票据；已准入连接允许完成。普通会话过期仍不撤销独立传输票据。账号关联保存在票据自身，聊天使用稳定账号身份，旧匿名消息保持原归属。
- 登录失败过多时返回 `429 Too Many Requests`。
- 密码计算共享容量已满时返回 `503`、`code=auth_capacity_exhausted` 和 `Retry-After: 1`，不会无限排队。
- `GET /api/auth/me`：返回 `{ "authenticated": true, "role": "user", "expiresAt": "...", "idleExpiresAt": "..." }` 或管理员信息。
- `POST /api/auth/heartbeat`：登录后由前端在页面可见且用户活跃时调用，刷新 `idleExpiresAt`；空闲过期后返回 401。
- `POST /api/auth/logout`：清理服务端会话和 Cookie，返回 `{ "ok": true }`。

### 目录与文件

- `GET /api/dirs`：返回共享资源数组，普通用户字段为 `id/name/type/allowDownload/allowUpload/canDownload/canUpload`；管理员响应额外包含 `root` 便于配置管理展示。普通用户不会收到服务端真实路径。
- `GET /api/upload-policy`：返回登录态上传页需要的大小和扩展名限制，前端会在真正传输前提示明显的限制错误，避免大文件传到一半才失败。
- `GET /api/share-origins?currentOrigin=http://localhost:5173`：仅管理员可访问。当前 origin 表示浏览器正在使用的入口；显式公开 origin 由前端公开地址配置补充；网卡项只是与后端 listener 范围匹配的本机候选；嵌套的 listener 数据仅描述进程绑定 socket，不是可复制的公开 URL。候选不保证防火墙、NAT、端口映射、代理或 TLS 已经可达，也不会改变令牌授权或自动决定管理员应该复制哪个地址。
- `GET /api/files/list?dirId=default&path=subdir`：返回：

```json
{
  "dir": "default",
  "path": "subdir",
  "entries": [
    { "name": "a.txt", "isDir": false, "size": 12, "modifiedAt": "2026-05-18T10:00:00Z", "path": "subdir/a.txt" }
  ],
  "canUpload": true,
  "canDownload": true
}
```

  如果 `path` 不存在会返回 `404` 和中文提示，例如 `{"error":"路径不存在，请检查路径或返回上级目录。"}`；如果路径包含绝对路径或 `..` 等非法片段，会返回 `400` 和 `路径不合法` 提示。

  对 `type: file` 的单文件资源，`GET /api/files/list?dirId=manual` 会返回一个文件条目；下载票据可使用空路径或返回条目的 `path`。

- `POST /api/files/download-lease`：登录态下载前兑换短期票据，请求 `{ "dirId": "default", "path": "a.txt" }`，返回 `{ "url": "/api/files/download-by-lease?lease=...", "expiresAt": "..." }`。
- `GET /api/files/download-by-lease?lease=...`：使用下载票据下载文件，支持 HTTP Range 断点续传；不要求页面会话仍然有效，但会校验票据未过期、目录仍允许下载、文件大小、修改时间和可用内容哈希未变化。
- `GET /api/files/download?dirId=default&path=a.txt`：兼容保留的直接下载接口，仍要求请求开始时有有效会话。
- `POST /api/files/upload-lease`：登录态创建上传票据，请求 `{ "dirId": "default", "path": "subdir", "fileName": "a.bin", "fileSize": 123, "resourceVersion": "...", "operationId": "..." }`。入队时从 `/api/dirs` 保存 `resourceVersion`；返回 409 `resource_version_changed` 时须重新选择目标。响应包含 `lease`、`uploadUrl`、`rawUploadUrl`、`expiresAt`、`operationId` 和 `operationToken`。一次性上传用 `Authorization: Bearer <lease>`，状态查询和取消另用 `operationToken`，二者均不得写入 URL。
- `GET /t/upload-operation` 和 `POST /t/upload-operation/cancel`：登录态和公开上传共用，携带 `Authorization: Bearer <operationToken>`。以响应中的 `state` 为准：`ready` 尚未开始，`uploading` 正在写入，`committing` 正在发布，`completed` 已保存并返回最终 `fileName`，`failed` 或 `cancelled` 可重试，`unknown` 需核对实际文件。取消请求不能撤回已经发布的文件。终态查询窗口为 24 小时；免密或访问密码共享的回执随服务停止而失效。
- 每个文件生成独立 `operationId`（1–128 个 ASCII 字母、数字或 `._:-`）。同一主体重试未保存的文件时沿用该 ID 和原目标。若签票响应丢失且确定尚未发送文件，请在人工重试时换用新 ID。正文发出后若响应丢失，先查回执；遇到 409 `upload_operation_conflict` 或无法确认结果时，不要换 ID 自动重发。
- `POST /api/files/upload-raw-by-lease`：推荐路径。使用上传票据提交原始文件字节流，必须带 `Authorization: Bearer <lease>`，请求体就是文件内容，`Content-Length` 必须等于创建票据时的 `fileSize`，允许 `0` 字节文件。后端使用票据绑定的目录、路径、文件名、大小和资源授权指纹，不信任 Cookie、查询参数或请求体里的目标字段；同名文件仍不覆盖。该入口会从连接开始登记传输记录，管理员页可实时看到进度并取消。
- `POST /api/files/upload-by-lease`：兼容保留路径。仅接受登录态上传票据，使用 `multipart/form-data` 文件，必须带 `Authorization: Bearer <lease>`；新前端默认不再使用它。公开上传票据不能调用该接口，公开 raw 上传必须走 `/t/upload-raw-by-lease`，公开旧客户端继续使用 `/t/:token/upload`。
- `POST /api/files/upload`：兼容保留的登录态 `multipart/form-data` 上传接口，字段 `dirId`、`path`、`file` 或 `files`，兼容多文件。推荐把 `dirId/path` 放在查询参数中；如果放在表单字段中，必须出现在文件字段之前。该接口会流式落盘并执行上传数量、单文件大小、请求总量、扩展名策略校验。返回：

```json
{ "ok": true, "uploaded": 2, "files": [{ "name": "a-1.txt", "path": "subdir/a-1.txt", "size": 12 }] }
```

### 全局聊天室

聊天室只有一条全局消息流，已登录普通账号、TOTP 访客和管理员均可访问；公开分享访客没有聊天权限。正文是纯文本，所有聊天响应都带 `Cache-Control: no-store`。

- `GET /api/chat/capabilities`：普通用户和管理员均可访问，返回当前 `maxMessageChars`、`maxMessageBytes`、固定 `maxRequestBytes: 8192`、`withdrawWindowSeconds` 以及 history/changes 页大小边界。
- `GET /api/chat/messages?beforeId=&limit=`：普通 history，默认 50、最大 100，使用 keyset 分页；响应同时返回 `generation` 与 `latestChangeSeq`。普通 DTO 在 active、withdrawn 和 deleted tombstone 中都返回 `sourceIP`；撤回和删除消息返回 `body: null`，且不包含撤回原文、`authorKey`、`deletedBy` 等内部字段。
- `GET /api/chat/changes?afterSeq=N&generation=G&limit=`：普通增量流，默认 50、最大 500。generation 缺失/非法返回 400 `chat_generation_invalid`；generation 不匹配、`afterSeq` 高于高水位或变更序列不可信时返回 409 `chat_cursor_reset_required`，客户端必须丢弃本地消息并重新拉 history。
- `POST /api/chat/messages`：发送 `{ "body": "纯文本" }`。包含 JSON 语法、空白和 escape 的完整原始请求体最多 8192 bytes；解码后的正文还要分别满足 2000 code points 和配置的 8192 UTF-8 bytes 默认上限。发送同时受 session/IP/global 三层限速。
- `POST /api/chat/messages/:id/withdraw`：普通用户只能在默认 300 秒窗口内撤回自己的 `user` 消息；管理员不能借普通接口撤回他人消息。
- `GET /api/admin/chat/messages`、`GET /api/admin/chat/changes`：仅管理员可访问。分页与 generation/reset 契约和普通接口一致，并在 withdrawn 消息的 `body` 中保留撤回原文；来源地址同样通过 `sourceIP` 返回。
- `DELETE /api/admin/chat/messages/:id`：仅管理员可访问。删除任意 active/withdrawn 消息，正文原子置 `NULL`，所有视图只保留 tombstone。审计不记录正文。
- `POST /api/admin/chat/messages/batch-delete`：仅管理员可访问，严格 JSON 且原始请求体最多 4096 bytes：`{ "ids": [3, 8, 12] }`。必须提供 1–100 个不重复的正整数；未知字段、尾随 JSON、错误类型或重复 ID 返回 400 `chat_batch_delete_request_invalid`，非 JSON Content-Type 返回 415 `chat_batch_delete_content_type_invalid`，超限返回 413 `chat_batch_delete_request_too_large`。active/withdrawn 均可删除，每条消息都会执行 `body=NULL` 并产生独立、连续的 delete change；任一 ID 不存在、已删除或发生并发冲突时返回 409 `chat_batch_delete_conflict`，整批正文、状态和 changes 均不发生部分修改。成功响应为 `{ "deletedCount": 3, "mutations": [{ "message": { ... }, "eventSeq": 21 }] }`，每个 `eventSeq` 只表示对应即时 mutation，不能用作全局 changes cursor。
- `POST /api/admin/chat/messages/clear`：仅管理员可访问，严格 JSON 且有独立的 4096-byte 上限。请求必须是 `{ "confirm": "CLEAR_ALL_MESSAGES", "expectedGeneration": 4, "expectedLatestChangeSeq": 120 }`；未知字段、尾随 JSON、错误类型或错误确认值返回 400 `chat_clear_request_invalid`，非 JSON Content-Type 返回 415 `chat_clear_content_type_invalid`，超限返回 413 `chat_clear_request_too_large`。后端在事务内对 generation 与 change 高水位做 CAS；陈旧值或重放返回 409 `chat_clear_conflict`，不删除聊天数据。CAS 成功后同一事务删除 `chat_messages` 和 `chat_changes`；任一表实际删行才把 generation 加一，两表都空时是 generation 不变的 no-op。成功响应为 `{ "clearedCount": 42, "generation": 5, "latestChangeSeq": 120 }`，其中 `latestChangeSeq` 是删除前高水位。SQLite 自增序列不会清零，后续 message ID/change seq 继续递增；旧 generation 客户端必须 reset 并重新拉 history。

history 的消息、generation 和高水位来自同一短只读快照。首版客户端使用短轮询，不使用 WebSocket/SSE；页面隐藏时暂停轮询，恢复可见后继续，因此没有后台未读推送承诺。history 的 `latestChangeSeq` 和 changes 的 `nextAfterSeq` 才能推进全局同步；发送、撤回、删除响应里的 `eventSeq` 只标识该 mutation 事件，不能直接跳过其间事件作为 cursor。retention 按 90 天或 50000 条先到者分批清理，每批默认 500；只要实际删除消息，同一事务会推进 generation，使旧客户端在下一次 changes 请求收到 reset。

聊天 create/withdraw/单删/批删共享 destructive read gate，retention 的每个短 batch 与 clear 使用 exclusive gate；批量 ID gate 按唯一 ID 升序获取后才开始事务，避免逆序批量死锁。这个协调语义只覆盖**单个后端进程和同一个 SQLite 实例**，不提供跨进程、跨主机或分布式互斥。单删、批删和 clear 的“不可恢复”仅指应用层 API 与当前表状态；它不承诺擦除 SQLite 历史页、WAL、备份、快照或外部日志。

### 临时令牌

以下 `/api/tokens` 管理接口仅管理员可访问。

- `GET /api/tokens`：返回数组，字段为 `id/type/dirId/path/expiresAt/maxUses/uses/uploadedBytes/revoked/valid/reason/createdAt`，不会泄露哈希，也不会再次返回明文 token。前端仅在创建响应中显示一次可复制链接。
- `POST /api/tokens`：创建令牌。请求兼容驼峰与旧蛇形字段：

```json
{
  "type": "download",
  "dirId": "default",
  "path": "a.txt",
  "ttlMinutes": 30,
  "maxUses": 1
}
```

下载令牌的 `path` 必须指向已存在的具体普通文件，不能指向不存在的路径、目录、FIFO、socket 或设备；符号链接解析后的目标也必须是普通文件。若下载路径不存在或不可安全共享，会返回不包含系统文件类型和真实路径的稳定错误。

也兼容 `dir_id`、`ttl_seconds`、`expires_at`、`max_uses`。响应中的明文 token 只出现一次：

```json
{ "id": 1, "token": "...", "url": "/t/.../download", "infoUrl": "/t/.../info" }
```

上传令牌的 `url` 为 `/t/{token}/upload`。

- `POST /api/tokens/:id/revoke`：撤销令牌，让尚未过期且未用尽的链接立即失效，并同步清理该令牌已兑换的下载票据。用于应急止血或提前结束分享。
- `DELETE /api/tokens/:id`：删除令牌记录。删除也会让令牌失效并清理相关下载票据，但主要语义是移除管理列表中的历史记录。
- `GET /t/:token/info`：公开令牌信息。无效时返回 `{ "valid": false, "reason": "expired|revoked|exhausted|upload_quota_exhausted|resource_unavailable|permission_disabled|not_found" }`；有效时返回 `{ "valid": true, "type": "download", "path": "a.txt", "expiresAt": "...", "maxUses": 1, "uses": 0, "uploadedBytes": 0, "uploadMaxBytes": 107374182400, "uploadMaxFileBytes": 107374182400, "uploadRequestMaxBytes": 107374182400 }`，不会暴露目录 ID。
- `POST /t/:token/download-lease`：公开下载令牌兑换短期下载票据，兑换时原子消耗一次使用次数。
- `GET /t/download-by-lease?lease=...`：公开票据下载，支持 Range 续传且不重复消耗令牌次数。
- `GET /t/:token/download`：兼容保留，会显示确认下载页；用户主动点击后才 `POST` 兑换票据，避免链接预览或安全扫描提前消耗一次性下载次数。
- `GET /t/:token/upload`：后端兼容保留的简易上传页；推荐对外分享前端 `/share/:token` 页面。
- `POST /t/:token/upload-lease`：请求 `{ "fileName": "a.bin", "fileSize": 123, "operationId": "..." }`，目标由分享链接指定。响应字段与登录态签票一致，`rawUploadUrl` 为 `/t/upload-raw-by-lease`。签票不扣次数和容量。
- `POST /t/upload-raw-by-lease`：提交原始文件字节流，携带 `Authorization: Bearer <lease>`，`Content-Length` 必须等于票据文件大小。准入时预占一次使用次数和声明容量；确认失败或取消后退回。若进程在文件发布和写入回执之间中断，恢复后状态为 `unknown`，保留预占以避免重复结算。
- `POST /t/:token/upload`：兼容保留的 `multipart/form-data` 上传接口，字段 `file` 或 `files`。旧客户端可继续使用；新前端默认先兑换公开上传票据并走 raw 上传。

令牌使用次数与上传累计容量通过 SQLite 条件更新原子预占，避免并发绕过 `maxUses` 或累计容量限制。下载令牌会先确认目标文件存在后再预占次数并创建下载票据；后续同一票据的普通下载或 Range 续传不会重复增加 `uses`。上传令牌在保存失败时会释放预占次数和预占容量。

### 审计与健康检查

- `GET /api/audit/logs?page=1&pageSize=50`：仅管理员可访问，分页返回 `{ logs, page, pageSize, total, totalPages }`，`pageSize` 最大 200。旧的 `?limit=100` 数组响应仍兼容保留。
- `GET /api/transfers/active`：仅管理员可访问，返回 `{ "transfers": [...] }`。上传记录包含 `id/type/status/source/dirId/path/fileName/totalBytes/transferredBytes/currentSpeedBps/averageSpeedBps/startedAt/updatedAt/clientIP/cancelable`；公开分享上传的 `source` 为 `public_token`。下载记录带 `bestEffort: true`，速度字段可能为空或不精确。
- `POST /api/transfers/:id/cancel`：仅管理员可访问。上传会触发取消、打断请求读取、停止写入并清理临时文件；下载保持极速发送路径，不保证可靠取消，通常返回 409 表示不可可靠取消或任务已结束。
- `GET /api/health/live`：仅表示进程仍可响应，不查询数据库；draining 期间仍返回 200。
- `GET /api/health/ready`：检查初始化、draining 状态和最多 2 秒的数据库 Ping；不可接收新流量时返回 503。
- `GET /api/health`：保留为 readiness 兼容别名。

### 配置管理

以下 `/api/config` 接口仅管理员可访问，返回和接收的都是安全配置视图，不包含 TOTP Secret、管理员密码摘要、数据库路径等敏感字段。

- `GET /api/config`：返回共享资源、上传策略、令牌策略和下载票据策略摘要。
- `PUT /api/config/upload-policy`：修改 `storage.allowed_extensions` 与 `storage.blocked_extensions`；后端会统一小写化、补前导点、去重，拒绝 `*`、重叠项和异常字符。
- `GET /api/config/file-picker/roots`：系统模式返回系统入口，受限模式返回配置的 roots。
- `POST /api/config/file-picker/resolve`：JSON `{ "path": "绝对路径" }`，返回对应 root 及相对虚拟路径；支持 Windows 盘符和 UNC，保留路径大小写。
- `PUT /api/config/accounts`：保存注册开关、审批策略和临时码登录开关。
- `GET /api/config/file-picker/list?rootId=uploads&path=/docs&page=1&pageSize=100&sort=name&order=asc`：列出目录；路径使用 `/` 分隔的相对路径并分页返回，默认目录优先，再按名称排序；`sort` 支持 `name/type/size/modifiedAt`。
- `POST /api/config/file-picker/validate`：最终选择前校验文件或目录，返回可填入现有资源表单的规范化绝对路径。
- `POST /api/config/resources`：新增目录或单文件资源，请求示例：`{ "id": "manual", "name": "说明文档", "type": "file", "path": "/data/manual.pdf", "allowDownload": true, "allowUpload": false }`。
- `PUT /api/config/resources/:id`：修改已有资源。资源 ID 作为配置边界，修改时不允许在表单中变更 ID。
- `DELETE /api/config/resources/:id`：删除资源。已有令牌不会被删除，但后续会因资源不存在而不可继续使用。

保存资源时后端校验 ID、实际路径、类型与读写权限；受限模式额外检查 root 范围。成功后原子更新 `settings.yaml`，保留备份并热更新资源列表。目录资源写入 `storage.dirs`，单文件写入 `storage.shares`；管理员身份文件独立保存，服务设置保留未修改字段。

`file_picker` 与 `storage` 同属服务设置顶层。`system` 模式允许管理员浏览并发布服务进程可访问的路径，`restricted` 模式按 `roots` 限制。未设置 `mode` 的旧配置也采用 `system`；需要保留原范围时，请显式设置 `restricted`。普通用户和公开分享始终只访问已发布的共享位置。容器内的可选路径由挂载和进程权限决定。

管理员配置页还会调用 `/api/share-origins` 展示“服务访问地址”：浏览器当前 origin 与显式公开 origin 是可复制入口，本机网卡地址仅是候选，listener socket 则只用于诊断后端绑定。网卡/listener 匹配不能证明外部防火墙、NAT、反向代理或 TLS 已打通。

下载带宽限制建议在 Nginx、Caddy、Traefik 等反向代理层统一配置，应用层保持对 HTTP Range 和长连接下载的稳定支持。

## Docker

部署步骤、Compose 命令、端口和挂载权限见[仓库根 README 的“部署”](../README.md#部署)。

示例 Compose 将 Nginx 固定在 `172.28.0.10`。在后端启用 `server.trust_proxy_headers` 并将 `server.trusted_proxy_cidrs` 设为 `["172.28.0.10/32"]`。内置 Nginx 覆盖 `X-Real-IP`、`X-Forwarded-For`、`X-Forwarded-Host` 和 `X-Forwarded-Proto`。若网段冲突，请同时修改 Compose 子网、Nginx 地址和可信 CIDR，重启后端。直接运行后端时保持 `false` 和空列表。

后端镜像不会包含本地配置、数据库、上传文件或构建产物；最终以非 root 用户 `filetrans` 运行，并通过 `wget` 调用 `/api/health/ready` 做 readiness 检查。部署时必须将宿主机 `backend/config/` 目录挂载到 `/app/config/`，使 `backend/config/config.yaml` 对应容器内 `/app/config/config.yaml`，不能只挂载单个配置文件。

首次 SIGTERM/SIGINT 会先将 readiness 置为 503，再无限等待活跃上传、`c.Download`、Range 和其他请求自然完成，然后停止 maintenance 并关闭数据库；不会撤销 lease、删除 session 或主动取消传输。Compose 示例的 `stop_grace_period: 24h` 是容器运行时最终强杀上限，不是应用传输 timeout；可能超过 24 小时的部署必须提高该值。Kubernetes 应相应设置足够大的 `terminationGracePeriodSeconds`，并使用 readiness endpoint 摘除流量。keep-alive IdleTimeout 只帮助关闭请求间空闲连接，ReadTimeout/WriteTimeout 仍为 0。

生产入口 `cmd/server` 使用 `server.Runtime` 统一管理 readiness、maintenance、Fiber 和数据库关闭。旧的 `server.New*` 构造器仅为已有测试和嵌入兼容保留；新的生产集成应使用 `NewRuntimeWithOptions` 并调用 `Runtime.Shutdown`。

上传和下载可以持续数小时。反向代理的传输超时应表示“连续无数据进展的空闲超时”，而不是从请求开始计算的固定总时长；不要用固定总传输超时中断仍在持续传送数据的连接。

## 前端 dist 放置

前端构建后，将产物放在配置的 `web.static_dir`（例如 `../frontend/dist`）。后端会托管静态文件，并对非 `/api`、非 `/t` 路径回退到 `index.html`，适配单页应用路由。

## 清除数据库和运行记录

后端会在启动时自动迁移 SQLite 表结构，因此可以通过删除或清理数据库来重置运行记录。执行前请先停止后端服务，并根据需要备份数据库和上传目录。

- **清空全部数据库记录**：删除 `database.path` 指向的 SQLite 文件后重启服务，默认配置示例：

  ```bash
  cd backend
  rm -f data/filetrans.db
  go run ./cmd/server -config config.yaml
  ```

- **只清空访问记录**：保留会话、令牌和下载票据，只删除审计日志：

  ```bash
  cd backend
  sqlite3 data/filetrans.db "DELETE FROM audit_logs; VACUUM;"
  ```

- **让所有登录态、上传票据和分享链接立即失效**：保留审计日志，清除会话、上传票据、下载票据和令牌：

  ```bash
  cd backend
  sqlite3 data/filetrans.db "DELETE FROM sessions; DELETE FROM upload_leases; DELETE FROM download_leases; DELETE FROM tokens; VACUUM;"
  ```

- **清除上传文件**：上传目录以 `storage.dirs[].path` 为准；默认示例目录可这样清理：

  ```bash
  rm -rf backend/uploads/*
  ```

如果修改过 `database.path` 或开放目录路径，请以实际配置为准，不要直接套用默认路径。

## 测试

```bash
go test ./...
go vet ./...
go build ./cmd/server
```
