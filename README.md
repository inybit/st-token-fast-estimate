# Token Fast Estimate

SillyTavern 扩展：把「发消息前逐条计算 token」从 **N 次串行 HTTP 往返** 降为 **~0ms**，代价是首次估算可能有 1-2 条消息的偏差。

## 问题

SillyTavern 在构建上下文时，为每条消息各发一个 HTTP 请求去数 token：

```js
// public/scripts/tokenizers.js:846  countTokensOpenAIAsync()
for (const message of messages) {
    ...
    const data = await jQuery.ajax({ url: tokenizerEndpoint, data: JSON.stringify([message]) });
    token_count += Number(data.token_count);
}
```

900 条消息的长聊天 → 50+ 次串行请求，每次一次往返，累计 **15-20 秒** 的空等。

实测（本机 ST 1.19.1，容器内直接测量）：

| 项 | 数值 | 说明 |
|---|---|---|
| tiktoken 单次编码 114 字符 | **0.125 ms** | 算力成本，可忽略 |
| 本机回环 HTTP 往返（含服务端） | **6.21 ms** | `fetch` 到 `127.0.0.1:8000` 实测 |
| 单条消息完整计数（本地） | ~6.3 ms | 往返 + 算力 |
| 50 条串行（本地） | **~315 ms** | 本机部署的实际基线 |

**关于「15-20 秒」的说法**：参考项目报告的数字并非普适。它成立的条件是——

- 客户端与服务端**跨网络**（远程 VPS / 反向代理 / 跨地区），单次往返 200-500ms；
- 或首次触发 **wasm tokenizer 加载**（Claude / Llama3 / Qwen2，其中 Qwen2 还要从 GitHub 下载模型文件）。

`WebTokenizer` 的实例缓存在服务端进程内（`src/endpoints/tokenizers.js:205`），所以 wasm 加载只发生一次，不是每次请求的成本。

因此本扩展的收益取决于部署形态：

| 场景 | 50 条计数耗时 | 扩展后 |
|---|---|---|
| 本地 Docker（本机回环） | ~315 ms | ~1 ms |
| 远程 VPS / 跨网络 | 10-20 s | ~1 ms |
| 首次冷启动（wasm 加载） | 数秒 | ~1 ms（估算） |

**结论**：无论哪种形态，拦截层都把「随消息数线性增长的往返」变成常数，收益在 300ms 到 20s 之间，取决于网络。

## 模拟验证

`harness.mjs` 复刻 ST 的 `countTokensOpenAIAsync()` 调用序列（每条消息一次 `await` POST），用 RTT=6.21ms（本机实测）跑 50 条消息：

```
--- simulated (NOT real ST) ---
RTT=6.21ms  messages=50
baseline (no ext) : 317 ms  50 serial HTTP  tokens=1290
cold cache (1st)  :   7 ms  50 bg HTTP     tokens=1775  (97.9% faster)
warm cache (2nd)  :   1 ms   0 HTTP        tokens=1290
warm exact?       : YES — matches the real tokenizer
```

复现：`node harness.mjs`（需 Node ≥ 18）。这是模拟，不是真机 ST 验证。

## 方案

拦截 `XMLHttpRequest`（`jQuery.ajax` 的底层），对所有 `/api/tokenizers/*/count` 请求：

```
请求到达
  ├─ 扩展缓存命中        → 同步返回真实值（~0ms）
  ├─ 缓存未命中          → 同步返回字节估算 ceil(bytes/3.35)（~0ms）
  │                        └─ 同时后台发真实请求，成功后写入缓存
  └─ 下次同样的消息       → 命中缓存，返回精确值
```

估算比率 `3.35` 与 SillyTavern 自己的 `BYTES_PER_TOKEN`（`guesstimate()`）一致，且按 **UTF-8 字节** 计算，对中文比按字符数更接近真实值。

## 安装

SillyTavern → 扩展（Extensions）→ **Install extension** → 填入本仓库地址：

```
https://github.com/inybit/st-token-fast-estimate
```

安装后刷新页面，在 **扩展设置** 面板中找到「Token Fast Estimate」条目。

## 设置项

| 项 | 说明 |
|---|---|
| Enable fast token estimation | 总开关。关闭后所有请求原样走 ST 原生路径 |
| Bytes per token | 估算比率，默认 3.35。若发现计数系统性偏高/偏低可微调 |
| Status | `IndexedDB (persistent)` 正常；`memory only` 表示缓存不持久；`INACTIVE` 表示未生效 |
| Cached entries | 已缓存的条目数 |
| Session | 本次会话统计：缓存命中 / 估算 / 回填成功 / 回填失败 |
| Clear cache | 清空扩展自己的缓存 |

设置（开关、比率）存在浏览器 `localStorage`（key `token-fast-estimate:settings`），**不使用** ST 的 `extension_settings`。原因：ST 1.19+ 把它改成了 ES module 导出，不再挂到 `window` 上，第三方扩展只能靠相对路径 import ST 内部模块才能拿到，跨安装布局脆弱。本扩展的拦截器不需要 ST 的任何状态，因此完全独立于 ST 的模块图。

副作用：设置是 per-browser 的，换设备不跟随；换浏览器需要重设一次。

## 缓存归属（重要）

本扩展**不写 SillyTavern 自己的 token 缓存**。ST 用内部未导出的 `getStringHash()` 生成缓存 key，扩展侧无法复现，硬写进去只会污染它。

扩展使用独立的 IndexedDB 库 `TokenFastEstimate`，key 为 `model + "\0" + 请求体原文`。所以：

- ST 原生缓存与本扩展缓存是两份，互不干扰；
- 卸载扩展后不残留任何 ST 侧数据；
- 全部判定与返回都在拦截层完成，**不会出现「返回慢路径」的情况**。

## 已知取舍

- **首次估算偏高**：缓存未命中时返回 `ceil(bytes/3.35)`。这个值通常略高于真实值（保守），可能导致首次少包含 1-2 条旧消息；下一次发消息即恢复精确值。
- **只对 `jQuery.ajax` 链路生效**：ST 目前的 tokenizer 请求全部走这条路（1.19.1 已验证）。若未来 ST 改用 `fetch`，扩展会自动失效并在面板显示 `INACTIVE`，不会静默出错。
- **不影响服务端**：纯前端拦截，不修改 ST 任何文件，无需重启容器。

## 与参考项目的差异

参考 [ransxd/sillytavern-incremental-save](https://github.com/ransxd/sillytavern-incremental-save) 的 Token 快速估算补丁改的是 `getTokenCountAsync()` 里的 `else` 分支。在 ST 1.19.1 上该分支对 OpenAI 用户**不可达**——`getTokenCountAsync()` 的 OpenAI 路径直接 `return counterWrapperOpenAIAsync(str)`，真正串行请求发生在 `countTokensOpenAIAsync()`。本扩展拦截的是实际执行的那条链路。

参考项目另包含「增量保存」与「图片代理」，这两个功能需要修改服务端源码并重启，无法以扩展形式实现，本项目不包含。

## 卸载

扩展 → Delete。缓存随扩展的 IndexedDB 库独立存在，可在删除前用面板的「Clear cache」清掉。

## License

MIT
