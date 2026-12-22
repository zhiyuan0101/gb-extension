# Gemini Auto-Bridge（极简 Chrome / Edge 扩展）

无需安装油猴，零外部依赖。每次在 `gemini.google.com` 打开新对话时，自动挂载你指定的自定义 MCP 连接器（如 `GemBridge`）。

## 安装步骤（30 秒）

1. 在 Chrome 打开 `chrome://extensions`（Edge 打开 `edge://extensions`）。
2. 打开右上角 **开发者模式（Developer mode）**。
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择本目录：`d:\proj\gemini-bridge\gb-extension`。
4. 点浏览器右上角的 **Gemini Auto-Bridge** 图标，把“连接器名称”改成你在 Gemini 中配置的名称（默认 `GemBridge`），点击保存。
5. 刷新 `https://gemini.google.com/app`，每次开新对话都会自动挂上连接器。
