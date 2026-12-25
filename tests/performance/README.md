# 后端性能基线

推送 `candidate/**` 分支时，自动执行 `quick` 同机对照和 `short` 断线恢复测试。基线取候选分支和默认分支的共同祖先；两者相同时只测当前提交。

在 **Actions → Backend benchmarks → Run workflow** 中手动运行时，默认 `quick` 只测所选提交。要同机对照，在 `baseline_sha` 填入该分支已审核的祖先提交完整 SHA（40 位小写十六进制）。长测需手动选择 `stress`。

也可以在仓库根目录用已登录的 GitHub CLI 触发。将 `master` 换成目标分支；工作流需已存在于默认分支。

```bash
gh workflow run benchmark.yml --ref master -f profile=quick
# 在提交历史里确认基线属于目标分支，且两份源码均可信后再执行：
read -r -p '已审核的祖先提交 SHA: ' base
gh workflow run benchmark.yml --ref master -f profile=stress -f baseline_sha="$base"
gh run list --workflow benchmark.yml --event workflow_dispatch --limit 5
read -r -p 'Run ID: ' run
gh run watch "$run" --exit-status
gh run download "$run" --pattern 'backend-benchmarks-*' --dir ".slim/temp/bench-$run"
```

同一台 Ubuntu runner 先测当前提交，再测基线。工作流仅授予 `contents: read`，不保留检出凭据，不接收仓库地址、任意 ref 或命令。它从本仓库历史提取祖先的 `backend/`，将当前版本的三个 `transit_benchmark_test.go` 和一个 `transport_tcp_benchmark_test.go` 放入基线，使用同一个 Go 工具链和运行脚本。**祖先关系不能证明代码可信**：不要选择未经审核的分支或提交。若早期版本缺少兼容的业务接口、测试夹具或依赖，任务会失败并保留已采集的日志，不将缺失项当成零。

## 负载与边界

| 档位 | GOMAXPROCS | 每项目标时长 × 采样次数 | 两项上传各自每次采样 | 目录规模 |
| --- | ---: | --- | --- | --- |
| `quick` | 2 | 200 ms × 3 | 16 次 | 合成 1 千、1 万；磁盘 1 千 |
| `stress` | 4 | 5 s × 5 | 128 次 | 另加合成 5 万 |

每个版本串行运行三个包。`RunParallel` 仅用于注册表及 SQLite，工作协程数等于 GOMAXPROCS。单仓库同时只运行一份任务；常规组和上传组分别限时 14 分钟和 2 分钟，单版本步骤限时 17 分钟，整个任务限时 40 分钟。脚本要求临时目录所在分区至少剩余 2 GiB，单文件写入上限 128 MiB（含构建中间文件）。仅用临时目录内的合成数据，不监听网络端口。磁盘目录只建空文件，单个传输样本为 1 MiB，上传后立即删除。两项上传计时样本每版本各写入 48 / 640 MiB，合计 96 / 1280 MiB，另有 Go 校准、数据库与构建开销，不是峰值磁盘占用。

| 基准 | 一次操作与已有测试入口 |
| --- | --- |
| `Directory` | `ListDirectory` 首页 100 条。沿用 `TestListDirectoryBoundedPaginationAndMetadataFailure` 的模拟目录，固定乱序、10% 目录，1 万/5 万项分别全扫和限扫 5 千；另测真实目录读取和元数据。模拟数据不代表真实磁盘延迟。 |
| `Registry` | 8 / 128 个常驻上传记录；并发执行一次下载注册、32 次进度更新、一次快照和下载移除，核对总字节与剩余记录。测的是注册表操作，不是上传回调频率。 |
| `Download` | 参照 `TestDownloadResponseCleanupLifecycle` 驱动实际 Fiber 路由并消费响应流。预热票据首次使用后，比较整文件、64 KiB Range、每次重验完整哈希的相同 Range，检查状态、区间和实际响应长度。 |
| `RawUpload` | 参照 `TestRawUploadLeaseSuccessAndSingleUse`，直接插入一次性票据，走原始上传路由、检查落盘大小并删除文件；不含登录和签发接口。 |
| `UploadPrimitives` | 独立测量真实临时文件、同步、发布及 SQLite 操作，使用相同大小的内存数据和文件库，不走 HTTP 路由。 |
| `SQLiteMixed` | 真实文件库，沿用 `TestSessionIdleAndDownloadLeaseLifecycle` 和审计分页入口。每轮会话查询、下载票据查询、心跳写、审计写、关键词分页各一次。预置 64 条审计，保留 64 条，每 16 次写入清理。 |

### 1 MiB 上传分段

`RawUpload` 的 `ns/op` 仍从准备票据计到删除文件。各 `*-ns/op` 是每次采样内每次操作的平均耗时，报告再对各次采样取中位数。

| 指标前缀 | `RawUpload` 计时边界 |
| --- | --- |
| `lease` | 构造测试票据、计算哈希并调用 `CreateUploadLease` 插入数据库，不是签发接口延迟。 |
| `admit` | 插入后到第一次读请求体，包括构造请求、校验和兑换票据、准入及临时文件准备。 |
| `stream` | 第一次读请求体到读出 EOF，包括各块写入和进度更新。 |
| `reply` | EOF 到处理函数返回，包括关闭文件、提交检查、发布、回执和审计、生成响应；不含网络传输。 |
| `cleanup` | 返回后检查状态及流、重置请求上下文、核对文件大小并删除文件。 |

`UploadPrimitives` 单独计量 `temp`（创建并保护临时文件）、`copy`（按 256 KiB 分块从内存读、向文件写）、`sync`（显式 `File.Sync`）、`fence`（`BeginUploadCommit`）、`publish`（校验文件身份并原子发布，不覆盖同名文件）和 `receipt-audit`（`CompleteRawUpload` 在同一事务完成回执和两条审计，含按策略触发的事务后清理）。该项总耗时还包括准备和兑换票据、改权限、关闭及清理文件等。**显式同步仅为独立探针，原始上传路由不调用它。两项结果不能相加，分段中位数之和也不等于全程中位数。**

## 查看报告与复现

运行摘要展示各指标的中位数；制品保留 14 天，含 `environment.txt`（提交、机器、工具链和基准文件摘要）、`head.txt`、可选 `base.txt` 及 `report.md`。`Δ = 当前 / 基线 − 1`；无基线或基数为零时不计算。`ns/op`、`B/op`、`allocs/op` 通常越低越好，传输的 `MB/s` 只计算有效载荷。`waits/op`、`wait-ns/op` 是数据库连接池累计等待次数和时间除以混合操作数，不是请求延迟分位数。不要混比两种档位；共享 runner 上应重复同档同机对照，不能凭单次变化判定回归。这不是公网吞吐、代理、客户端或长连接稳定性测试。

在隔离的 Linux 验证机上复现单提交，需 Bash、GNU coreutils、对应 `backend/go.mod` 的 Go 工具链、CGO/C 编译器和 Python ≥ 3.10。在仓库根目录执行：

```bash
set -eo pipefail
mkdir -p .slim/temp
export TMPDIR="$PWD/.slim/temp"
out=$(mktemp -d "$TMPDIR/bench.XXXXXXXX")
bash tests/performance/run.sh quick backend | tee "$out/head.txt"
python3 tests/performance/report.py "$out" quick current > "$out/report.md"
```

要重算已有对照报告，用含 `head.txt` 和 `base.txt` 的制品目录替换 `$out`，按 `environment.txt` 选择档位和提交：`python3 tests/performance/report.py "$out" stress "$head_sha" "$base_sha"`。无需重新执行负载。

## 回环 TCP 下载

上述 `Download` 只测处理函数。`download-tcp.sh` 另用真实 IPv4 回环连接和 HTTP/1.1 下载 16 MiB 整文件与其中的 1 MiB 区间，使用 2 个 Go 工作线程配额。每组采样 5 次，每次连续下载 8 次。预热时比对内容；计时期间复用同一连接和票据，核对状态、区间和接收长度。

Linux 同机对照的原始输出单独保存在 `tcp-head.txt` 和可选的 `tcp-base.txt` 中，不并入 `report.md`。Windows 和 macOS 的当前版本样本见候选分支 Packages 工作流的 `Sample native TCP downloads on the candidate` 步骤。回环测试包含客户端和本机网络栈开销，不代表无线网络速度，也不能单独证明系统使用了零拷贝。

## 桌面版长连接与故障注入

这是独立的功能稳定性测试，不计入上述基准。选择 **Actions → Desktop upload soak → Run workflow**，只在已审核的分支运行。默认 `short` 让同一个上传请求持续 60 秒；手动选择 `long` 则持续 125 分钟，跨过默认上传票据和分享链接的有效期。也可用 GitHub CLI 选择其中一档：

```bash
gh workflow run soak.yml --ref master -f profile=short
# 需要 2 小时以上的远程运行时间时，改用：
gh workflow run soak.yml --ref master -f profile=long
gh run list --workflow soak.yml --event workflow_dispatch --limit 5
```

工作流构建嵌入前端的 Linux 桌面二进制，在隔离目录启动真实进程。`soak.py` 复用 `scripts/smoke-desktop.py` 的控制客户端和端口选择逻辑，所有请求仅发往本机回环地址。通过条件：

1. 默认收件箱已登记在途上传，临时文件已写入，分享次数与容量已按完整请求预占。只发出开头 64 KiB 后主动重置 TCP，要求操作回执变成 `failed`、次数和容量均退回、在途数归零且收件箱清空。
2. 同一操作 ID 重新领票，旧操作凭据失效。新连接发出 64 KiB 后，每 2 秒再发 4 KiB，不允许自动重连。检查回执仍为 `uploading`、临时文件持续增长、目标文件尚未发布。长档不要求已过期的分享链接继续接受新请求。
3. 最后 10 秒从控制台停止服务。新请求必须返回 503，原上传仍保持在途，发送完毕后收到 200。服务完成停止，收件箱仅剩一个目标文件，按顺序逐块比对每个字节并确认没有尾部数据，桌面进程正常退出。

运行摘要仅记录测试阶段、时间、字节数和失败类型，不上传配置、原始日志或文件。每次仅运行一条上传流，合成文件不足 15 MiB；测试前要求至少 2 GiB 可用，运行时单文件限 32 MiB。套接字超时 15 秒，短/长档脚本分别限时 5/130 分钟，含构建的任务上限为 20/150 分钟。该测试验证本机 TCP、桌面控制面与文件落盘，不模拟公网、反向代理或硬件断电。
