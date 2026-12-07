# Token Fast Estimate

SillyTavern 扩展：把「发消息前逐条计算 token」从 **N 次串行 HTTP 往返** 降为 **本地估算，~0ms**。

不改 SillyTavern 任何源码，通过 Git URL 安装。

## 问题

SillyTavern 在构建上下文时，为每条消息各发一个 HTTP 请求去数 token：

```js
// public/scripts/tokenizers.js  countTokensOpenAIAsync()
for (const message of messages) {
    ...
    const data = await jQuery.ajax({ url: tokenizerEndpoint, data: JSON.stringify([message]) });
    token_count += Number(data.token_count);
}
```

50 条消息 = 50 次串行往返，每次 200-900ms，累计 **15-45 秒** 的空等，期间 `/generate` 无法发出。

## 方案

拦截 `window.jQuery.ajax`，所有 `/api/tokenizers/*/count` 请求**不再发往服务端**，直接返回字节估算值：

```
请求到达
  └─ 返回 ceil(UTF-8 字节数 / bytesPerToken)
     └─ 不发网络请求，不写任何缓存，~0ms
```

**串行逻辑完全保留**：ST 仍然逐条计算、逐条 `await`、算完才发 `/generate`。变的只是每次计算的来源，从网络往返变成纯本地算术。

### 为什么能拦截

`tokenizers.js` 内的 `countTokensOpenAIAsync()` 调用的是**全局** `jQuery.ajax`（它没有 `import $`，依赖 `window.jQuery`），并 `await` 其结果。替换 `window.jQuery.ajax` 后返回一个已 resolve 的 thenable，`await` 在微任务内完成，循环不再等待网络——等价于上游补丁删掉循环里的 `await`，但不需要改源码。

参考项目 [ransxd/sillytavern-incremental-save](https://github.com/ransxd/sillytavern-incremental-save) 改的是 `getTokenCountAsync()` 的 `else` 分支，在 ST 1.19.1 上对 OpenAI 用户不可达；本扩展拦截实际执行的那条链路。

## 关于精度：抽样校准

估算公式是 `ceil(UTF-8字节数 / R)`，`R` 默认 3.35（与 ST 自己的 `BYTES_PER_TOKEN` 一致）。但真实比率随内容变化：中文、emoji、代码的字节/词元比差异很大。

所以扩展内置**抽样校准**：

| 阶段 | 采样率 | 说明 |
|---|---|---|
| 冷启动（样本 < 20） | 1/5 | 快速积累样本 |
| 稳态（样本 ≥ 20） | 1/50 | 维持校准 |

- 采样请求走 `requestIdleCallback`（浏览器空闲时），**并发上限 1**，不会和 `/generate` 抢连接
- 每累积 10 个样本，用**中位数**重算比率，钳制在 `[2.5, 5.0]`
- 比率存在 `localStorage`，跨会话保留
- 可在面板关闭自动校准，改用手动设定

**校准只提高估算准确度，不会让单条消息变精确**——精确值需要那条消息的真实计数，而那正是要避免的请求。

## 模拟验证

`harness.mjs` 复刻 ST 的 `countTokensOpenAIAsync()` 调用序列（每条消息一次 `await` POST），RTT=900ms，50 条消息：

```
--- simulated (NOT real ST) ---
RTT=900ms  messages=50  (mock tokenizer = chars/1.6)
baseline (no ext) : 45063 ms  50 HTTP  tokens=1290
with extension    :     5 ms  12 HTTP (samples)  tokens=1745
loop blocked?     : NO (good)
HTTP reduction    : 50 -> 12 requests

calibration ratio : 4.680  (samples=12)
estimate error    : 35.3% at default ratio -> -1.9% at calibrated ratio
```

复现：`node harness.mjs`（需 Node ≥ 18）。模拟中 mock tokenizer 的比率故意设为 1.6 字符/词元，与默认 3.35 相差悬殊，用来检验校准能否收敛。

## 安装

SillyTavern → 扩展（Extensions）→ **Install extension** → 填入：

```
https://github.com/inybit/st-token-fast-estimate
```

安装后刷新页面（建议 Ctrl+Shift+R，避免旧模块缓存），在 **扩展设置** 面板中找到「Token Fast Estimate」。

## 设置项

| 项 | 默认 | 说明 |
|---|---|---|
| Enable fast token estimation | 开 | 总开关。关闭后所有请求原样走 ST 原生路径 |
| Auto-calibrate ratio from sparse samples | 开 | 抽样校准。关闭则只用手动设定的比率，**完全不发任何网络请求** |
| Bytes per token | 3.35 | 手动比率。自动校准样本不足时也用它 |
| Active ratio | — | 当前生效的比率，以及来源（auto / manual） |
| Session | — | 本次会话：估算次数 / 采样次数 / 采样成功数 |

设置存在 `localStorage`（`token-fast-estimate:settings`），校准数据在 `token-fast-estimate:calibration`。**不使用** ST 的 `extension_settings`——ST 1.19+ 把它改成了 ES module 导出，不再挂 `window`，第三方扩展拿不到。本扩展的拦截器不需要 ST 的任何状态，完全独立于 ST 的模块图。

副作用：设置和校准结果都是 per-browser 的，换设备不跟随。

## 不写任何缓存

扩展**不存 token 计数**，也**不写 ST 自己的 token 缓存**。

早期版本曾把真实计数缓存到 IndexedDB 回填，实测在动态内容（带时间戳、状态变量的 prompt）下命中率为 0，属于纯损耗，因此移除。现在只有 `localStorage` 里几十字节的校准比率。

## 已知取舍

- **估算有偏差**：单条消息的估算值与真实 tokenizer 有差异，校准后通常能收敛到 ±5% 内。ST 按估算值决定上下文塞多少消息，估算偏高会少塞几条（保守），偏低可能触及窗口上限，ST 的 `token_padding` 会兜底。
- **只对 `jQuery.ajax` 链路生效**：ST 1.19.1 的 tokenizer 请求全部走这条路。若未来 ST 改用 `fetch`，扩展会自动失效并在面板显示 `INACTIVE`，不会静默出错。
- **不影响服务端**：纯前端拦截，不修改 ST 任何文件，无需重启容器。

## 卸载

扩展 → Delete。`localStorage` 里遗留的两个 key 可在浏览器控制台删除：

```js
localStorage.removeItem('token-fast-estimate:settings');
localStorage.removeItem('token-fast-estimate:calibration');
```

## License

MIT
