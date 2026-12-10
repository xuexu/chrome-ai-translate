# AI 网页翻译

基于 Manifest V3 的 Chrome AI 网页翻译插件，支持在网页中原位翻译可见文本。

## 在 Chrome 中加载

- 打开 `chrome://extensions`。
- 启用 `Developer mode`。
- 点击 `Load unpacked`。
- 选择当前项目目录。
- 打开扩展设置页，配置 BaseURL、API Key、模型和语言（BaseURL 必填，不再内置任何默认中转地址）。

## 功能

- 使用后台 Service Worker 代理跨域 AI 请求，支持 OpenAI 兼容 Chat Completions 和 Anthropic Messages API。
- **按段落整段翻译**：同一块级元素里的文本（含链接、加粗等内联标签）合并成一条，用 `⟦n⟧…⟦/n⟧` 标记各片段发给模型，译文按标记写回原节点，既有完整上下文又保留样式；标记被模型破坏时自动退回逐节点翻译。
- **译文缓存**：IndexedDB 持久缓存（按接口、模型、语言、提示词和原文哈希），最多 2 万条，设置页可一键清空；页面内另有内存缓存，还原后再翻译不重复请求。
- **自动重试**：429 / 5xx / 超时 / 网络错误最多重试 2 次（遵守 Retry-After）；JSON 解析失败重试 1 次；失败段落再自动重排 2 次，仍失败时点击红色悬浮球只重试失败部分。
- **站点开关**：弹窗里可按站点隐藏悬浮球、设置打开即自动翻译；设置页可改为默认隐藏悬浮球。
- **覆盖更全**：翻译 iframe（跟随顶层页面开关）、页面开放的 Shadow DOM、`placeholder` / `title` / `alt` 属性；尊重 `translate="no"` 和 `.notranslate`；不再跳过长文本。
- **更省性能**：未开启翻译时不挂任何观察者；开启后分片遍历登记 IntersectionObserver，只在元素进入视口时才读样式，样式与位置在单次处理内缓存。
- OpenAI 兼容接口默认使用 `response_format: json_object`，接口不支持时自动去掉。
- 注入 closed Shadow DOM 悬浮按钮，避免被网页样式污染；再次点击即可还原原文。
