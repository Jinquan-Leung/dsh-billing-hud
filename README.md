# dsh-billing-hud

DeepSeek Harness 的**计费悬浮条**：一个插件同时做三件事，全部可在设置里开关。

| 位置 | 内容 |
| --- | --- |
| 输入框下方 | 本会话预估花费（`¥0.42`），悬停看缓存命中 / 未命中 / 输出 / 缓存写入的分行明细 |
| 侧边栏头像上方 | 账户余额 + 当前高峰/空闲状态点 + 充值入口 |
| 设置 → 插件 → 计费悬浮条 | 两个读数的开关、时段判定、货币符号、刷新间隔、单价表，以及一块运行状态 |

插件还对外提供 `priceBand` 客户端服务：任何插件都能 `ctx.get('priceBand')` 复用同一份
“北京时间高峰/空闲 + 中国法定节假日”日历，避免各算各的。

> 无账号绑定：插件不读取、不保存、不上传任何凭证。余额那一行只显示本机已登录账号
> 的界面数据，**关掉它就不会再发起任何账户请求**；费用估算完全在浏览器里算。
> 唯一的外部请求是按年拉取公开的中国法定节假日文件（可关闭）。

版本 `1.2.0`，变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 安装

需要 DeepSeek Harness `0.2.2-rc.5` 或更新版本（含 `dsh.client` 双面包机制）。

### 方式一：界面安装（推荐）

1. 把本仓库克隆或下载到自己的 DSH 工作区，例如 `<工作区>/dsh-billing-hud`：

   ```powershell
   git clone https://github.com/Jinquan-Leung/dsh-billing-hud.git
   ```

2. 打开 DSH → **设置 → 插件** → **添加插件**（Add plugin），选择这个目录。
3. 插件列表里出现 **计费悬浮条 / Billing HUD**，提示已应用即生效（必要时刷新页面）。

### 方式二：让 Agent 装

在 DSH 里对 Agent 说：

> 把 `<路径>/dsh-billing-hud` 这个本地插件装进当前 profile

Agent 会用 `plugin_manager` 的 `install_bundle` 完成同样的操作。

### 方式三：Release 包

从 Releases 下载最新的 `dsh-billing-hud-<版本>.tgz`，解压后按方式一添加目录。

## 配置

**设置 → 插件 → 计费悬浮条**：

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| 显示会话花费 | 开 | 关闭后输入框下方不再显示金额 |
| 显示账户余额 | 开 | 关闭后侧边栏不再显示余额，也**不再发起任何账户请求** |
| 按年拉取中国法定节假日 | 开 | 关闭后只用内置的 2026 年区间判断高峰/空闲 |
| 时段判定 | 自动 | 可固定为「高峰」或「空闲」，便于对账或截图；**只影响花费读数**，侧边栏状态点始终按真实日历 |
| 货币符号 | `¥` | 花费读数用的符号（最长 4 字符，失焦或回车生效） |
| 余额刷新间隔 | 60 秒 | 范围 15–3600 秒；窗口不可见时暂停，回到前台立即刷新 |
| 单价表（JSON） | `{}` | 覆盖内置单价，见下 |

设置保存在**本机浏览器**（`localStorage`，键 `dsh.billing-hud.settings.v2`；从 1.1.x 的
v1 键自动迁移一次），不写入 DSH 配置、不同步、不共享。无痕模式或配额受限时，改动只在
当前页面生效，设置页会明确提示。

### 单价表

内置表按 DeepSeek 公开价（元 / 百万 token）写死，高峰与空闲两档：

```json
{
  "models": {
    "deepseek-flash": {
      "peak":    { "cacheRead": 0.04, "cacheMiss": 2, "output": 8 },
      "offPeak": { "cacheRead": 0.02, "cacheMiss": 1, "output": 4 }
    },
    "deepseek-v4-pro": {
      "peak":    { "cacheRead": 0.3, "cacheMiss": 9, "output": 27 },
      "offPeak": { "cacheRead": 0.15, "cacheMiss": 4.5, "output": 13.5 }
    }
  },
  "aliases": { "deepseek-v4-flash": "deepseek-flash" },
  "fallback": "deepseek-flash",
  "unitTokens": 1000000
}
```

覆盖是**逐字段深合并**的：只需写要改的部分，其余继承内置表。

```json
{ "models": { "deepseek-flash": { "peak": { "output": 9 } } } }
```

- 上面的例子只改高峰输出价，高峰的 `cacheRead` / `cacheMiss` 以及整列 `offPeak` 保持不变。
- 模型键支持 `provider/model` 精确匹配（优先级最高），其次是裸模型名，再次是 `aliases` 别名，
  最后回落到 `fallback`。
- 也可以新增模型：`{ "models": { "my-model": { "peak": { "cacheRead": 0.1 }, "offPeak": { "cacheRead": 0.05 } } } }`。
- 缓存写入（`cacheWriteTokens`）按**未命中输入**计价，与 DeepSeek 的计费口径一致。
- 点「应用单价表」前会校验：结构、字段名、是否为非负数字，出错时给出具体路径
  （例如 `models.deepseek-flash.peak.output`）。填 `{}` 或点「恢复内置表」即回到默认。

## 时段判定

- 北京时间周一至周五 **09:00–12:00、14:00–18:00** 为高峰；周末与中国法定节假日全天空闲；
  空闲单价为高峰的一半。
- 日历以 UTC+8 固定偏移计算（中国 1991 年起无夏令时），因此结果与本机时区无关。
- 内置 2026 年官方区间，并按年从
  [`NateScarlet/holiday-cn`](https://github.com/NateScarlet/holiday-cn)
  （国务院办公厅公告的机器可读镜像，jsDelivr → GitHub raw 两个源）刷新，缓存 24 小时；
  失败时静默回落到内置表，不打断任何读数。
- 读数在**下一天价边界**（09:00 / 12:00 / 14:00 / 18:00，以及节假日切换）自动翻档，
  不是按轮询间隔漂移。

## 隐私与网络

| 行为 | 说明 |
| --- | --- |
| 读取凭证 | 不读取。余额来自 `ctx.remote.account` 的界面数据 |
| 保存凭证 | 不保存 |
| 上传数据 | 不上传 |
| 账户请求 | 仅在「显示账户余额」开启时，按配置间隔读取本机账号余额 |
| 其他请求 | 每年一次（缓存 24 小时）拉取公开节假日文件；关闭开关后为零 |

## 排障与运行状态

设置页底部的「运行状态」直接回答最常见的几个问题：当前档位、节假日日历状态与覆盖年份、
上次余额读取时间、单价表是内置还是自定义、插件版本。

调试时还可以在页面控制台查看：

```js
window.__DSH_BILLING_HUD__            // { version, getSettings(), getCalendar(), getBand() }
window.__DSH_HOLIDAY_TABLE__          // 最近一次日历刷新的状态
window.__DSH_BILLING_HUD_DEBUG__ = true  // 打印档位与余额读数的状态变化
```

| 现象 | 处理 |
| --- | --- |
| 余额显示「读取失败」 | 插件会自动退避重试（30 秒 → 5 分钟）；确认「设置 → 账号」里已登录，或把「显示账户余额」关一下再打开，会立即重试 |
| 看不到余额行 | 未登录、关闭了开关、或侧边栏处于收起状态（图标栏）——这三处都会隐藏整行 |
| 花费没有读数 | 本会话还没有 token（新会话首轮之前不显示），或会话尚未给出 `tokenUsage` 投影 |
| 花费与账单有差异 | 读数是**按当前模型单价对整条会话 token 投影的估算**：会话中途换过模型、跨过价档时会有偏差，以平台账单为准。需要严格对账时把「时段判定」固定成当时档位 |
| 时段显示不对 | 先看设置页「运行状态」里的日历状态；离线时用的是内置 2026 表。也可用 `window.__DSH_PRICE_BAND__ = { band: 'peak' }` 临时固定（调试用） |
| 改了 `client.js` 没生效 | 宿主按插件入口发布 bundle：DSH 的 HMR 会自动重载；没有重载时在「设置 → 插件」里禁用再启用一次，或重启应用 |
| 设置没保存 | 无痕模式或存储配额受限；此时设置只对当前页面生效，设置页会提示 |

## 架构

```
package.json        dsh.bundle.patch + dsh.client 声明、engines.dsh、scripts
cordis.patch.yml    一行：插入本包（Host 半边为空）
index.js            Host 半边：export function apply() {}
client.js           全部客户端逻辑（约 2.4k 行，按层组织，见下）
locale/             插件标题、描述与详情页路径（中 / 英）
docs/               插件详情页文档与插图（DETAIL.md / DETAIL.zh.md / preview.svg）
test/               离线测试：harness + 4 组 node:test
icon.svg            插件图标
CHANGELOG.md        版本记录
```

浏览器模块系统每个包只加载一个文件（不支持同步 `require` 相对文件），所以 `client.js`
内部按层组织，层与层只向下调用：

| 层 | 职责 |
| --- | --- |
| §1–§2 | 常量、纯值守卫、localStorage 安全访问、调试日志 |
| §3 | 北京时间墙钟、高峰窗口、下一次换档时刻 |
| §4 | 内置节假日表、镜像解析、缓存 |
| §5 | 内置单价、深合并覆盖、校验、费用估算 |
| §6 | 金额格式（花费读数 / 钱包各自规则） |
| §7 | 版本化设置存储、迁移、订阅 |
| §8 | 极简 observable（`getSnapshot` / `subscribe`） |
| §9 | `priceBand` 服务：共享日历与年度刷新 |
| §10 | UI 套件：图标、错误边界、表单控件、主题样式 |
| §11–§12 | 花费读数、余额行、设置页与运行状态 |
| §13 | 账户读取器：间隔、可见性、退避、释放 |
| §14 | 插件装配：服务、槽位注册、生命周期 |

不变量：

- 档位只有一个实现（`bandAt`），服务、回退、定时器与两处读数共用，读数不会互相矛盾。
- 每个定时器、监听器与 RPC 都属于某个插件 effect，插件卸载（含 HMR 重载）即全部释放。
- 每个读数都在错误边界内：渲染失败只会隐藏这一个读数并记录一次，不会影响宿主界面。
- 没有凭证读取、保存或上传路径。

## 兼容性

- 依赖槽位：`conversation.composer.dock`、`sidebar.footer.action`、`settings.plugins.tab`
- 提供服务：`priceBand`（`resolveBand` / `isHoliday` / `getSnapshot` / `subscribe`）
- 依赖服务：`remote.account`（账户命名空间，随远程层提供；余额行只读它）
- 验证环境：DSH `0.2.2-rc.5`，Windows 11，Electron Web GUI
- 插件停用后，其他消费方回落到各自的“星期几 + 时间窗口”近似判定，不会报错

## 开发

无需构建，纯浏览器 ES2020（React 与 Cordis 从宿主模块表取）：

```powershell
npm test          # 33 项离线测试（node --test）
npm run check     # 语法自检 + 全部测试
```

（本机 PowerShell 若禁止运行 `npm.ps1`，用 `npm.cmd run check` 或直接 `node --check client.js` +
`node --test`。CI 在 GitHub Actions 上跑同一套检查，无需安装依赖。）

测试通过 `test/harness.mjs` 在 Node 里按宿主契约评估 `client.js`（伪造
`__ModuleLoader__`、`require`、`localStorage`），再用 `__internals` 覆盖纯逻辑；
不依赖浏览器或网络。`__internals` 是非枚举的测试面，不是公开 API。

改完 `client.js` 后在设置 → 插件里重启本插件即可（或依赖 HMR 自动重载）。

## English

A billing HUD for DeepSeek Harness. One plugin, three surfaces:

- **Composer cost** — this session's estimated spend beside the token stats, with a
  cache-hit / cache-miss / output / cache-write breakdown on hover.
- **Sidebar balance** — the signed-in account's wallet, the current peak or
  off-peak band, and a top-up link, directly above the account avatar.
- **Settings → Plugins → Billing HUD** — both display switches, band pinning,
  currency, refresh interval, a sparse price table, and a runtime status card.

Peak hours are weekdays 09:00–12:00 and 14:00–18:00 Beijing time, excluding Chinese
statutory holidays; off-peak prices are half. Both readouts share one `priceBand`
client service, and both flip exactly at the band boundaries. Everything stays in
this browser (`localStorage`); no credential is read, stored, or sent anywhere, and
turning the balance row off stops every account request. The cost is an estimate —
the platform invoice is authoritative.

Install by adding this directory through **Settings → Plugins → Add plugin**, or
with `plugin_manager` `install_bundle`. Requires DSH `0.2.2-rc.5` or newer. Tests:
`npm test` (offline, Node 20+). MIT licensed.

## License

[MIT](LICENSE)