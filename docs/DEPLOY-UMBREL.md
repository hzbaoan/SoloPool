# 在 Umbrel 上运行 Solo Pool

Umbrel 使用 GHCR 预构建镜像，无需在设备上安装 Node.js 或编译前后端。镜像中的一个进程同时提供 Stratum、网页和 API，并通过 Umbrel 的共享 Docker 网络连接 Bitcoin Core。

## 先发布镜像

将源码推送到自己的 GitHub 仓库后，在 **Actions → Build And Push GHCR Image → Run workflow** 中选择默认分支并执行。也可以推送 `v0.0.1` 这样的稳定版本标签触发构建。工作流使用自动提供的 `GITHUB_TOKEN`，权限已声明为 `contents: read` 和 `packages: write`，不需要另建发布用的 Secret。

镜像名自动使用小写仓库路径。模板中的示例地址为：

```text
ghcr.io/user/solopool-github:latest
```

部署前将 `user` 替换为实际发布账号或组织。工作流仅构建 `linux/amd64`，为镜像附加 SHA、Git 标签和 semver 标签；ARM64 设备无法直接使用此镜像。镜像构建不再等待完整生产验证，该验证由独立的 **Real Bitcoin Core regtest** 工作流执行。默认分支手动构建或稳定 `vX.Y.Z` 标签才更新 `latest`；其他分支和预发布版本不会更新它。使用其他 GitHub 仓库路径时，请在 Umbrel 的可选 `.env` 中填写 `SOLO_POOL_IMAGE=ghcr.io/你的用户名/你的仓库:latest`，或者直接修改 Compose 的 `image`。

首次发布后检查 GitHub Packages 中镜像的可见性；公开镜像可直接拉取。私有镜像需要先在 Umbrel 上执行 `docker login ghcr.io`，使用具有读取该包权限的凭据。以下部署命令以镜像已发布为前提。

## 配置文件怎样命名和挂载

仓库中的 `config.umbrel.json` 是模板，实际运行配置建议命名为 **`config.json`**。使用已发布镜像部署时，只需在 Umbrel 上同一个目录放置以下两个文件：

```text
solo-pool/
  docker-compose.umbrel.yml
  config.json                 # 已填写本机 RPC 设置的实际配置
```

`config.umbrel.json` 仅用于首次准备配置，无需保留在部署目录。如果通过克隆仓库取得模板，可通过 SSH 登录 Umbrel，在仓库目录执行；已有实际 `config.json` 时直接编辑即可：

```sh
# 已有 config.json 时不要覆盖。
test -f config.json || cp config.umbrel.json config.json
nano config.json
```

填写 `BITCOIN_RPC_USER`、`BITCOIN_RPC_PASSWORD`，并核对 Bitcoin App 显示的 RPC 地址和端口。默认模板使用 `http://bitcoin_bitcoind_1:8332`，其中主机和端口分别填写在 `BITCOIN_RPC_URL` 与 `BITCOIN_RPC_PORT`。这里的主机是容器名称，不能填容器自身的 `127.0.0.1`。

可用下面的命令查看共享网络中的实际容器名称与地址：

```sh
docker network inspect umbrel_main_network --format '{{range .Containers}}{{.Name}} {{.IPv4Address}}{{"\n"}}{{end}}'
```

如果实际网络名称不同，设置 `UMBREL_DOCKER_NETWORK`。先启动并同步 Bitcoin App，确认它允许矿池容器访问 RPC。`BITCOIN_ZMQ_HASHBLOCK_URL` 应与该 App 实际发布的 hashblock 地址一致；不使用 ZMQ 时填空字符串，长轮询仍然工作。ZMQ 仅订阅 hashblock，mempool 模板变化通过长轮询更新。行为与验证范围见 [统一验证文档](../VALIDATION.md)。

Compose 已配置以下只读挂载，无需改名容器中的文件：

```yaml
environment:
  SOLO_POOL_CONFIG: /app/config.json
volumes:
  - type: bind
    source: ${SOLO_POOL_CONFIG_FILE:-./config.json}
    target: /app/config.json
    read_only: true
    bind:
      create_host_path: false
  - solo-pool-data:/app/DB
```

默认将 Compose 文件所在目录的 `./config.json` 自动只读挂载到容器 `/app/config.json`，无需设置 `SOLO_POOL_CONFIG_FILE`，也无需在启动命令中手动指定配置路径或追加挂载参数。Compose 中的 `SOLO_POOL_CONFIG` 已告诉程序读取容器内的文件，无需在终端手动设置。自动挂载不会生成配置内容：`config.json` 必须提前存在，文件不存在会直接报错，不会自动创建同名目录。如果要保留宿主文件名 `config.umbrel.json`，可在可选 `.env` 中设置 `SOLO_POOL_CONFIG_FILE=./config.umbrel.json`；容器内仍是 `/app/config.json`。

使用默认设置时无需另建 `.env`、`DB` 目录或 P2P 状态文件。Docker 会在首次启动时创建 `solo-pool-data` 命名数据卷，数据库和 P2P 状态保存在该卷中；程序、前端和健康检查脚本均已包含在镜像中，无需在部署目录放置源码、`Dockerfile`、`node_modules` 或 `scripts`。

程序和健康检查都会读取 JSON，加载顺序保证数据库也使用该配置。优先级为**容器环境变量 > 程序读取的 `.env` > JSON**，显式空字符串也会覆盖 JSON。JSON 使用当前模板中的环境变量键名，值支持字符串、数字和布尔值，`_comment` 仅用于说明；不支持嵌套配置或 `null`。文件不可读或格式错误时会停止启动。

容器以 UID/GID `1000:1000` 的 `node` 用户运行，配置文件需要对它可读。若出现 `EACCES`，可在宿主调整该文件的组权限：

```sh
sudo chgrp 1000 config.json
chmod 640 config.json
```

`config.json` 已被 Git 和镜像构建上下文忽略；`config.umbrel.json` 及其他 `config.*.json` 也不进入构建上下文。

## 拉取和启动

```sh
docker compose -f docker-compose.umbrel.yml pull
docker compose -f docker-compose.umbrel.yml up -d
docker compose -f docker-compose.umbrel.yml logs -f solo-pool
```

默认访问方式：

| 用途 | 地址 |
| --- | --- |
| 仪表盘与 API | `http://Umbrel的局域网IP:3334`，API 前缀 `/api` |
| 矿机地址 | `stratum+tcp://Umbrel的局域网IP:3333` |
| 矿机用户名 | `你的Bitcoin地址.矿机名称` |
| 矿机密码 | `x` |

Solo Pool 的收益地址由矿机用户名中的 Bitcoin 地址决定。

Umbrel Compose 固定容器内部端口为 `3333/3334`、监听地址为 `0.0.0.0`、数据库路径为 `/app/DB/solo-pool.sqlite`，这些环境变量优先于 JSON。修改宿主端口、绑定地址、镜像或配置文件路径时，可在 Compose 同目录新建可选 `.env`，例如：

```dotenv
SOLO_POOL_IMAGE=ghcr.io/user/solopool-github:latest
SOLO_POOL_CONFIG_FILE=./config.json
SOLO_POOL_STRATUM_PORT=3333
SOLO_POOL_WEB_PORT=3334
SOLO_POOL_STRATUM_BIND=0.0.0.0
SOLO_POOL_WEB_BIND=0.0.0.0
UMBREL_DOCKER_NETWORK=umbrel_main_network
```

该 `.env` 用于 Docker Compose 插值，不会作为 `env_file` 注入容器；RPC、难度、P2P 等应用设置均填写在 `config.json`。默认端口对局域网可达；公开仪表盘没有登录，应按实际访问范围限制网络或配置可信 HTTPS 代理。

## 首页矿机连接地址展示

在实际挂载的 `config.json` 中设置 `STRATUM_PUBLIC_URL`，例如：

```json
"STRATUM_PUBLIC_URL": "stratum+tcp://mine.example.com:3333"
```

这是现有 JSON 对象中的一个字段，添加时注意相邻字段之间的逗号。默认模板为空字符串：未设置、空字符串或只有空白时首页隐藏连接提示；填写完整 URL 后显示。留空即可关闭展示，无需另设布尔开关。已有部署应修改 `config.json`，只修改 `config.umbrel.json` 模板不会改变正在挂载的配置。

`STRATUM_HOST` 继续只控制容器内监听地址，Compose 固定为 `0.0.0.0`；展示地址不从它或网页域名推导。如果宿主的 `SOLO_POOL_STRATUM_PORT=4333`，填写 `stratum+tcp://mine.example.com:4333`，容器内 `STRATUM_PORT` 仍保持 `3333`。也可填写局域网 IP；IPv6 地址使用方括号，例如 `stratum+tcp://[2001:db8::1]:3333`。

此项只控制网页提示，不会自动创建域名解析、开放端口或关闭挖矿服务。Umbrel 的可选 `.env` 不会作为应用配置注入容器，因此此项应写入 `config.json`。容器中显式设置的同名环境变量优先于 JSON，包括空字符串。

修改后执行 `docker compose -f docker-compose.umbrel.yml up -d --force-recreate`，然后刷新网页；配置不支持热重载。

## VarDiff 配置与生效时间

`config.json` 中的 `DIFFICULTY_*` 会用于每个矿机连接的自动难度调整。当前 Umbrel 模板的初始难度为 `8192`、下限为 `1024`、目标为每分钟 `6` 个有效 share，普通调整窗口为 `30` 秒。主要参数如下：

| 参数 | 模板值 | 作用 |
| --- | --- | --- |
| `DIFFICULTY_RETARGET_SHARE_BURST` | `8` | 完整窗口前达到该份数且提交足够快，可提前升难度 |
| `DIFFICULTY_VARIANCE_PERCENT` | `30` | share 间隔的容忍偏差 |
| `DIFFICULTY_RETARGET_SMOOTHING` | `0.25` | 普通窗口的平滑系数，越小调整越缓慢 |
| `DIFFICULTY_MAX_STEP_UP` | `2` | 普通窗口单次最高升至旧难度的 2 倍 |
| `DIFFICULTY_MAX_STEP_UP_BURST` | `32` | burst 单次最高升至旧难度的 32 倍 |
| `DIFFICULTY_MAX_STEP_DOWN` | `0.5` | 单次最低降至旧难度的一半，仍受下限约束 |

默认每 `7.5` 秒检查一次，普通降难度要等完整窗口；有 share 时受平滑与容忍范围影响，可能需要多个窗口才形成决策。无 share 的完整窗口也可以生成下降决策，但决策先保存为 pending，等待下一次公开 GBT/P2P fast 模板才实际应用；等待期间不复合计算，也不会每 30 秒继续降低。burst 达标后要等下一次检查，再等公开模板消费决策，不是在第 8 份 share 到达时立即发送新难度。

**配置文件只在进程启动时读取，不支持热重载。** 修改后执行 `docker compose -f docker-compose.umbrel.yml up -d --force-recreate`；仅编辑文件或重连矿机不会读入新配置。下一公开模板应用 pending 难度时，先下发 `mining.set_difficulty`，再发送必要的版本 mask 更新和使用新难度的 notify；不因调难度重推当前模板，旧任务仍按原分配难度校验和计费。

矿机在初始化前提交的 `mining.suggest_difficulty` 可以覆盖初始难度，但仍被 min/max 限制；没有建议值的 `cpuminer` 使用限制在 min/max 内的 `0.1`，按当前 Umbrel 模板即 `1024`。因此首个难度不一定等于 `DIFFICULTY_DEFAULT`，后续自动调整仍然运行。容器内同名环境变量优先于 JSON，排查改配置无效果时也应检查是否存在覆盖。

## 持久化、备份与更新

`solo-pool-data:/app/DB` 用于持久化 SQLite 数据库、P2P 管理状态和待提交区块记录。备份需要包含实际的 Docker 数据卷和宿主 `config.json`；不要执行 `docker compose down -v`，它会删除数据卷。

Umbrel 的 RPC 和其他应用设置统一填写在 `config.json`。Compose 数据卷按项目名称隔离；更换目录或 `-p` 项目名会选择另一组数据卷。更新时保持 Compose 项目目录与项目名称一致，以使用同一个数据卷。普通 `docker-compose.yml` 与原生 Node.js 使用 `.env` 配置。

更新镜像或修改 JSON 后，在原目录执行：

```sh
docker compose -f docker-compose.umbrel.yml pull
docker compose -f docker-compose.umbrel.yml up -d --force-recreate
docker compose -f docker-compose.umbrel.yml ps
```

重新创建容器也会重新挂载文件，适用于编辑器通过替换文件保存 JSON 的情况。需要固定版本时，将 `SOLO_POOL_IMAGE` 改为已发布的版本标签或镜像 digest。

## 可选的 P2P 管理

JSON 中 `BITCOIN_P2P_FAST_PEER` 可设置为 `bitcoin_bitcoind_1:8333`。别名 `BITCOIN_P2P_FAST_PEERS` 同样只接受单个端点；单数键优先，包括显式空值。多个节点通过管理页面添加，逗号分隔的端点列表无效。固定连接时序为 TCP 连接超时 5 秒、握手超时 15 秒、重连间隔 3 秒。

在自己的电脑运行 `node -e "console.log(require('crypto').randomUUID())"` 生成私有 UUID，填写 JSON 中的 `p2p_fast_peer_uuid`（也支持 `P2P_FAST_PEER_UUID`，大写键优先）。重新创建容器后，打开 `http://Umbrel的局域网IP:3334/你的UUID` 建立管理会话。留空则关闭管理入口及自动发现，但 `BITCOIN_P2P_FAST_PEER` 指定的固定节点仍会连接。主网支持自动发现，测试网络支持固定节点管理。

管理页支持通过局域网 HTTP 地址或反向代理操作。页面会自动携带会话对应的 CSRF 凭据，避免代理改写 `Host` 或浏览器发送 `Origin: null` 时误报 `Cross-origin request denied`；无需配置 `CORS_ORIGIN`。升级修复镜像并重建容器后，请重新打开 `/你的UUID` 入口获取新会话和页面，再保存设置。反向代理需要正常转发 Cookie 和 `X-P2P-CSRF-Token` 请求头。

### P2P 数据目录与持久化

`P2P_FAST_DATA_DIR` 是可选的 P2P 数据目录配置。未设置或为空时，程序使用 `DATABASE_PATH` 所在目录；两项都未配置时使用 `./DB`。因此，当前 Umbrel Compose 将 `DATABASE_PATH` 固定为 `/app/DB/solo-pool.sqlite` 后，即使 JSON 中没有单独列出 P2P 数据目录，也默认使用 `/app/DB`。

如需显式声明，将以下字段合并到实际挂载的 `config.json`，保留其余配置：

```json
{
  "DATABASE_PATH": "/app/DB/solo-pool.sqlite",
  "P2P_FAST_DATA_DIR": "/app/DB"
}
```

`DATABASE_PATH` 是 SQLite 数据库文件路径，`P2P_FAST_DATA_DIR` 是容器内的目录路径。P2P 状态使用 JSON 文件保存，无需单独配置 P2P SQLite 文件或数据库服务：

| 文件 | 用途 |
| --- | --- |
| `p2p-fast-peers.json` | 管理的固定节点列表导出镜像 |
| `p2p-fast-auto.json` | 自动选点设置、固定节点与自动节点历史、黑名单等管理状态 |
| `p2p-fast-addresses.json` | 节点发现缓存 |

这些文件由相应功能按需创建和更新，无需手动建立。UUID 留空时不会初始化管理状态文件；发现缓存也仅在实际运行节点发现并保存缓存时生成，缺少这些文件不一定代表持久化配置有误。

现有的 `solo-pool-data:/app/DB` 挂载已同时覆盖主数据库和上述 P2P 文件，无需增加数据卷。若将 `P2P_FAST_DATA_DIR` 改为 `/app/DB` 之外的目录，应为该目录另配可写的持久化挂载。修改配置后执行 `docker compose -f docker-compose.umbrel.yml up -d --force-recreate` 使其生效。

更多节点生命周期与采矿行为说明见 [README](../README.md#p2p-管理) 和 [统一验证文档](../VALIDATION.md)。
