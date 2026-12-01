# 部署到服务器

Concordia 的服务器模式用一个访问密码保护整站，适合放在自己的云主机或家里的 NAS 上，通过浏览器远程使用。设置了 `CONCORDIA_PASSWORD` 环境变量即进入服务器模式。

## 用 Docker Compose

镜像由 GitHub Actions 构建并发布在 `ghcr.io/shayft/concordia`，有 amd64 和 arm64 两种架构，默认装好 Claude Code 与 Codex CLI。每个架构都先在容器里跑过冒烟测试（密码登录、网页保存 API Key 并在重启后保留、CLI 可执行）才会发布。

| 标签 | 含义 |
| --- | --- |
| `latest`、`main` | `main` 分支的最新版本 |
| `sha-<提交前 7 位>` | 某次提交的固定版本，适合锁定 |
| `0.1.0` 等 | 对应 `v0.1.0` 标签的版本 |

服务器上不需要源码，只要两个文件：

```sh
mkdir concordia && cd concordia
curl -fsSLO https://raw.githubusercontent.com/shayft/concordia/main/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/shayft/concordia/main/.env.example
# 编辑 .env：至少设置 CONCORDIA_PASSWORD（8 个字符以上）
docker compose up -d
```

浏览器打开 `http://服务器地址:8080`，输入密码登录。

不用 Compose 时，一条 `docker run` 也可以：

```sh
docker run -d --name concordia --restart unless-stopped -p 8080:8080 \
  -e CONCORDIA_PASSWORD='至少 8 个字符' \
  -v concordia-data:/data -v concordia-home:/home/node \
  ghcr.io/shayft/concordia:latest
```

想从源码构建（例如改了代码，或要不带 CLI 的镜像）时，克隆仓库后用构建覆盖文件：

```sh
git clone https://github.com/shayft/concordia.git && cd concordia
cp .env.example .env
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

| 环境变量 | 作用 |
| --- | --- |
| `CONCORDIA_PASSWORD` | 必填。登录密码。修改后所有已登录的浏览器需要重新登录。 |
| `CONCORDIA_PUBLIC_URL` | 通过 HTTPS 反向代理访问时填写用户实际输入的地址，如 `https://concordia.example.com`。用于来源校验和 Cookie 的 `Secure` 属性。 |
| `CONCORDIA_BIND` | 宿主机上发布的端口，默认 `8080`。反向代理与 Concordia 在同一台机器时改为 `127.0.0.1:8080`，避免绕过代理直接访问。 |
| `CONCORDIA_SECRET_KEY` | 可选。设置后用它（而不是数据卷里的 `secret.key`）加密网页保存的 API Key。设置之前已保存的 Key 需要重新填写一次。 |
| `CONCORDIA_IMAGE` | 可选。要运行的镜像，默认 `ghcr.io/shayft/concordia:latest`。填 `ghcr.io/shayft/concordia:sha-xxxxxxx` 可锁定版本。 |
| `CONCORDIA_HOST` / `CONCORDIA_PORT` | 容器内的监听地址和端口，默认 `0.0.0.0:8080`，一般不需要改。 |

### 数据卷

| 卷 | 内容 |
| --- | --- |
| `concordia-data` → `/data` | 工作区、任务、交付版本、连接目录、加密后的 API Key 和主密钥文件 `secret.key`。 |
| `concordia-home` → `/home/node` | Claude Code 与 Codex 的登录状态和配置。 |

升级：`docker compose pull && docker compose up -d`（从源码构建时为 `git pull` 后重新执行构建命令）。两个卷会保留。备份时停掉容器后复制 `concordia-data` 卷，`secret.key` 必须和数据库一起备份，否则恢复后已保存的 API Key 无法解密。

## 在网页里添加模型

登录后进入 **连接与成员 → 添加连接**：

- **Anthropic**：协议选 Anthropic Messages，地址 `https://api.anthropic.com/v1`。
- **OpenAI**：协议选 OpenAI Responses 或 Chat Completions，地址 `https://api.openai.com/v1`。
- **Gemini**：协议选 Gemini Native，地址 `https://generativelanguage.googleapis.com/v1beta`。
- **兼容网关**（DeepSeek、通义、OpenRouter 及自建网关等）：协议选 Chat Completions，地址填网关文档中的 API 根路径（通常以 `/v1` 结尾）。

在同一表单填写 API Key 和模型 ID（多个用逗号分隔）。可以添加任意多个连接。API Key 在服务器上用 AES-256-GCM 加密存放，网页只显示末四位，不会回显完整内容。

## 在容器里使用 Claude Code 和 Codex

镜像默认装好了两个 CLI（构建时加 `--build-arg INSTALL_CLIS=false` 可以不装）。在服务器上登录一次即可，登录状态保存在 `concordia-home` 卷：

```sh
docker compose exec -it concordia claude          # 在交互界面里执行 /login，按提示在浏览器完成授权
docker compose exec -it concordia codex login --device-auth
```

然后在网页添加 Claude Code 或 Codex 连接，可执行文件路径留空即可。Claude Code 连接需要勾选「已在 Claude Code 的 /status 核对没有受管设置」，自动执行时才会直接启动。

Codex 的只读沙箱依赖 Linux 的 Landlock 与 seccomp。如果宿主机内核或容器运行时不支持，Codex 执行会报沙箱错误，此时请改用 API 连接。

## HTTPS 反向代理

公网访问必须经过 HTTPS。以 Caddy 为例，在 `.env` 中设置 `CONCORDIA_BIND=127.0.0.1:8080` 和 `CONCORDIA_PUBLIC_URL=https://concordia.example.com`，然后：

```
concordia.example.com {
  reverse_proxy 127.0.0.1:8080 {
    flush_interval -1
  }
}
```

Nginx 需要保留 Host 头并关闭响应缓冲（实时更新使用 SSE）：

```
location / {
  proxy_pass http://127.0.0.1:8080;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_buffering off;
  proxy_read_timeout 1h;
}
```

只有来自本机和私有网段（Docker 网络、局域网）的代理会被信任 `X-Forwarded-*` 头。连续输错密码 5 次后，同一来源会被暂时锁定，锁定时间逐次加倍，最长 5 分钟。

## 自动执行与费用

在 **新需求** 点 **生成方案** 会发起一次模型调用；点 **开始执行** 后，系统会在方案显示的调用上限内自动派发全部任务并验收交付。需要更严格的控制时，在 **调用预算** 为全局、工作区、连接或成员设置调用次数、token 和并发上限，超出时会自动停止派发。任务板的 **全局停止** 随时可以中止正在运行的执行。
