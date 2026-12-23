# 会话回退 · 仅对话

基于 [dsh-session-rewind 1.9.1](https://github.com/2310770803/dsh-session-rewind) 的独立本地版，保留原 MIT 许可。适配 DSH 0.3.0-rc.4。使用插件管理器从本目录安装，原版应保持停用。

在自己的消息旁，生成中点铅笔停止并编辑，已停止时点铅笔编辑，已完成时点回退箭头。都会撤回该消息及后续对话，回填文本，不自动发送。正在生成另一轮时请先停止。回填前请另存输入框内已有草稿；不回填附件。

插件只向 DSH 会话追加替换标记，保留原始事件并兼容旧标记。Shift 不改变行为。没有工作区写入监听、文件快照或恢复接口，不调用 Git。既有代码修改、外部操作和原版留存的数据不受影响。

撤回采用空的 `developer/message` 替换节点，DSH 派生模型输入时不产生消息。每个会话加载后首次进入 `agent/pre-step` 时，只对仍在上下文中的旧版插件占位消息逐条追加替换事件。原始日志不删除；用户手写的同名文本不参与处理。

验证：`npm test`；在 DSH Desktop 环境中使用 `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/*.mjs` 额外运行真实宿主回放。发行检查：`npm pack --dry-run --ignore-scripts`。无需构建和第三方依赖。
