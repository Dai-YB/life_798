# WaterWidget

WaterWidget 是一个面向慧生活798用户的第三方 Android 设备控制客户端，提供多账户管理、饮水设备启动、钱包充值、用水消费统计、桌面小部件、快捷设置磁贴与设备二维码添加功能。

> 非官方项目，与慧生活798服务提供方无关。请仅使用你本人有权访问的账户和设备，并遵守相关服务规则。

## 功能

- 饮水设备一键启动 / 停止，接水结束后通知本次消费与估算水量
- 自动同步设备名称，支持设备别名、快捷移除和控制中心默认设备切换
- 短信登录与账户管理，分别检测用水与积分登录状态，支持重新验证对应端
- 查看校园钱包余额、通过支付宝充值，并核对服务端充值订单
- 扫描二维码或手动添加设备编号
- 每日签到、积分任务与按账号分组的执行记录，通知栏显示进度及已核验积分变化
- 本地优先的今日 / 本月 / 本年消费统计，支持按账号翻页查看消费记录
- 可隐藏预估水量或自定义金额与水量的统一兑换比例（不区分账号与设备）
- 桌面小部件、设备启动快捷设置磁贴
- 浅色、深色和跟随系统的显示模式

## 积分任务风险

首次进入积分任务页需阅读并确认风险提示。平台可能限制账号、扣除 / 清零 / 冻结积分，任务也可能失败或无法获得奖励；请求成功不等于奖励到账。本项目会核验执行期间的积分变化，但不能保证收益、到账或账号安全，也不能解除平台限制。

**目前积分冻结、任务提示成功但未到账等问题仍未解决，原因尚未确认。** 出现异常时请停止任务并向官方核实，勿反复运行期待自动恢复。

## 运行环境

- Android 13（API 33）及以上
- 仅提供 `arm64-v8a` 安装包，适用于现代 64 位 Android 设备

## Web 管理端

仓库的 [`web`](web) 目录提供适配手机端的多账号网站版本。普通用户端仅有“取水”和“账单”两页，提供设备扫码绑定与启停、固定开启的积分自动抵扣、账单统计、积分兑换到钱包及可选口令修改；设备按账号持久保存。取水前必须成功向上游确认 `useScore=1`，结算后再从正式账单核验实际积分抵扣；用户可在账单页选择最新版客户端提供的 100 / 1000 基础档位和兑换份数，例如 100 × 3 会在一次请求中兑换 300 积分。每笔兑换都必须经官方兑换账单核验，结果不确定时锁定重复请求，管理员仅负责人工核验。兑换并非自动抵扣门槛。每日签到、积分任务、执行记录和可持久化的定时计划仍仅由 `/life798` 管理后台统一批量管理。服务端采用 Node.js + SQLite，支持 Docker 部署，并针对 2 核 2G 服务器配置了资源限制、健康检查和日志轮转。

网站根路径 `/` 为用户端；管理入口不会在页面展示，管理员需访问 `/life798` 并使用独立账号密码。后台和用户端会话独立，进出后台不会清除浏览器内已登录的用户账号。新账号初始访问口令为 `life798`，建议尽快在账单页修改。账号默认参与定时积分任务，管理员可设置每日执行时间、提交间隔、启停计划或立即运行所有符合条件的账号。积分任务跨账号串行执行，不与同一账号的取水操作并行。

同一账号可以同时操作多个接水口。停止后可立即再次点击开始，服务端确认该接水口空闲后即可启动，无需等待上一笔账单。默认使用钱包；已签约用户可按账号选择在钱包明确拒绝时尝试一次支付宝免密，可能发生实际扣费。网络超时或启动状态不明时不会切换通道重发。

Web 1.1.2 使用 `3.1.11` 上游协议。每个手机号只需一次短信登录，用水与积分分别核验。旧账号先在后台点击「核验状态」，无需逐端收短信。异地手机使用前台访问口令不会重新登录上游。取水遇到正在运行的积分任务时可申请安全暂停，之后需要再次点击开始，不会自动启动设备。

积分任务只有进度、对应流水、可用余额变化都匹配才确认到账。当日有未确认的已发请求时，重新运行只核验、不重发。升级时保留数据库、主密钥及环境配置，确认 `UPSTREAM_PROTOCOL=latest` 后重新构建。可通过 `/api/health` 核对运行版本，正式使用前还需验证真实登录与设备。

```bash
cd web
cp .env.docker.example .env
docker compose up -d --build
```

完整配置、安全说明和反向代理要求见 [`web/DEPLOY.md`](web/DEPLOY.md)。

## Android 构建

项目采用 Gradle Kotlin DSL、Gradle 9.5、JDK 21、Kotlin 2.4 和 Jetpack Compose。源码通过 Gradle `sourceSets` 直接使用仓库根目录的 `src/main` 和 `src/test`。

### 配置参数

项目中的 API 地址、签名盐值等信息通过 `secrets.properties` 注入，**不会提交到版本控制**。构建前需手动创建：

1. 复制项目根目录的 `secrets.properties.example` 为 `secrets.properties`
2. 将其中的占位值替换为实际值

```bash
cp secrets.properties.example secrets.properties
# 然后编辑 secrets.properties 填入实际配置
```

当前公开客户端使用的网关为 `https://i.ilife798.com/api/v1`。Android 构建参数与 Web 服务端配置分开管理，仓库中的示例值不能用于真实服务请求。

> **说明**：未配置 `secrets.properties` 时项目仍可正常编译，但构建出的 APK 因缺少必要参数无法连接服务端。

### 构建命令

```bash
# JVM 单元测试
./gradlew testDebugUnitTest

# Debug APK
./gradlew assembleDebug

# 正式 Release（需设置签名环境变量）
./gradlew assembleRelease
```

Release 签名环境变量：`ANDROID_KEYSTORE_PATH`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`。不要提交密钥或密码。

GitHub PR 验证使用示例配置，不需要真实服务参数；标签发布还需配置上述五项 API Secrets，以及 `ANDROID_KEYSTORE_BASE64` 和三个签名密码 / 别名 Secrets。推送 `v*` 标签会触发发布流水线，已有同名 Release 时流水线不会替换其附件。

APK 默认输出位置：

```text
app/build/outputs/apk/debug/app-debug.apk
app/build/outputs/apk/release/app-release.apk
```

## 隐私与数据

应用的账户和设备配置保存在本机。请不要将设备控制登录信息、账户数据或二维码内容分享给他人。

## 致谢与第三方项目

- [miuix](https://github.com/compose-miuix-ui/miuix)：使用 `miuix-ui` 的下拉刷新组件和 `miuix-blur` 的模糊能力，并在应用内适配刷新布局与状态衔接；Apache-2.0 License。
- [QuickieExtended](https://github.com/T8RIN/QuickieExtended)：提供基于 CameraX 与 ML Kit 的二维码扫描能力；MIT License。
- 感谢 [wasdwx](https://github.com/wasdwx) 在 [PR #5](https://github.com/nocookies111/life-798/pull/5) 中贡献底部导航栏避让系统导航栏的修复。
- 感谢 [zhuying66](https://github.com/zhuying66) 在 [PR #22](https://github.com/nocookies111/life-798/pull/22) 中提出刷新验证码后的焦点改进；已结合异步加载流程适配整合。
- 感谢 [luckjokerwang](https://github.com/luckjokerwang) 在 [PR #24](https://github.com/nocookies111/life-798/pull/24) 中提供官方版本兼容问题的分析与修复建议；当前修复由本项目独立分析实现，未直接合并该 PR。

上述项目及其代码继续遵循各自的许可证，本项目的 MIT License 不替代其许可证。

## 免责声明

本项目按现状提供，不对可用性、准确性或使用结果作任何保证，使用风险由使用者自行承担；不免除或限制法律规定不得免除或限制的责任。

## 许可证

本项目采用 [MIT License](LICENSE)。
