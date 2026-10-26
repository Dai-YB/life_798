# 生活 798 Web 部署说明

本目录是 Android 项目对应的多账号 Web 管理端。默认演示账号为 `13800000000`，用户访问口令为 `life798`。演示模式不会请求真实设备。

## Docker 启动

```bash
cp .env.docker.example .env
# 编辑 .env，至少替换 ADMIN_USERNAME、ADMIN_PASSWORD、MASTER_KEY 和 PUBLIC_ORIGIN
docker compose up -d --build
docker compose ps
docker compose logs -f --tail=100
```

应用默认只监听服务器回环地址 `127.0.0.1:3103`。请使用 Nginx、Caddy 或服务器面板反向代理到该地址并启用 HTTPS；手机扫码、相机和 PWA 通知在非本机环境需要 HTTPS。

## 生产模式

将 `.env` 中的 `DEMO_MODE` 改为 `false`，并填写：

- `API_GATEWAY`：慧生活 API 网关；
- `API_CID`：积分端客户端标识；
- `APP_SIGN_SALT`：App 端积分签名盐值；
- `MINI_SIGN_SALT`：积分端签名盐值。

用户端固定使用根路径 `/`，访问服务器地址不会进入管理后台。管理员必须手动访问 `/life798`，使用独立管理员账号和密码登录，再通过图形验证码与短信验证码完成双端登录。页面不展示管理入口。

生产模式会在启动时强制检查安全配置：管理员账号不能使用 `admin`，密码至少 16 位、包含至少三类字符且不能包含账号或常见弱口令；`MASTER_KEY` 至少 32 位；`PUBLIC_ORIGIN` 必须为 HTTPS。上游令牌使用 AES-256-GCM 加密后存入 SQLite；`MASTER_KEY` 丢失后旧令牌无法解密，请放入服务器密钥管理或离线备份，不要提交到仓库。

## 自动任务模型

- 调度时间由 `TASK_CRON` 控制，默认每天北京时间 09:15；
- 所有启用且未到期的账号同时开始，充分利用 2 核服务器；
- 同一账号内部严格按签到、积分任务、到账核验串行执行；
- 双端任务合并并按 `refId` 去重，高风险借贷类任务默认跳过；
- 运行状态、每步日志和已核验积分变化持久化保存；
- 请求遇到失败会记录并结束对应账号，不阻塞其他账号。

## 2 核 2G 建议

Compose 已限制应用使用 1.75 核、1.5 GiB 内存，并启用 SQLite WAL、日志轮转与健康检查。保留约 512 MiB 给反向代理和系统。数据库在 `life798-data` 卷内，升级镜像不会丢失。

备份：

```bash
docker compose exec life798 node -e "const fs=require('fs');fs.copyFileSync('/app/data/life798.db','/app/data/life798-backup.db')"
docker cp life798-web:/app/data/life798-backup.db ./life798-backup.db
```

## 安全说明

- 仅管理本人有权访问的账号和设备，并遵守上游服务规则；
- 自动积分任务可能触发上游频率限制或风控，本项目不会绕过验证码或平台限制；
- 生产环境必须使用 HTTPS、强管理员口令和随机 `MASTER_KEY`；
- 管理员连续 5 次登录失败会冷却 15 分钟，用户连续 8 次失败会冷却 10 分钟；限制同时按来源 IP 和登录账号计算并持久化；
- 单账号在数据库层只允许一个“启动中/运行中”的取水请求，防止双击、重放或并发请求重复启动设备；
- 反向代理恰好位于应用前一跳时设置 `TRUST_PROXY=1`；若直接暴露 Node 服务，应设置为 `0`，避免伪造转发 IP 绕过限制；
- 建议通过防火墙只开放 80/443，不直接暴露 3103 端口。
