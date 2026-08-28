

# AI 网页翻译

基于 Manifest V3 的 Chrome AI 网页翻译插件，支持在 http/https 网页中原位翻译可见文本。

## 在 Chrome 中加载

1. 打开 `chrome://extensions`。
2. 启用 `Developer mode`。
3. 点击 `Load unpacked`。
4. 选择当前项目目录。
5. 打开扩展设置页，配置 BaseURL、API Key、模型和语言。

## 功能

- 使用后台 Service Worker 代理跨域 AI 请求。
- 支持 OpenAI 兼容 Chat Completions 和 Anthropic Messages API。
- 设置页可保存多份配置档案，并快速切换当前激活配置。
- 注入 closed Shadow DOM 悬浮按钮，避免被网页样式污染。
- 优先翻译当前可见文本，滚动时懒加载翻译进入视口的新文本。
- 设置页可配置翻译并发数，并行发送多个批次以提升大页面翻译速度。
- 在内存中备份原文，再次点击悬浮按钮即可还原页面。
