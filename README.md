# pi-wechat-gateway

**Pi 的微信通道入口（薄封装）**：本包不含实现，只声明 `pi.skills` 与命令行转发，并把实现包
[`wechat-gateway-cli`](https://www.npmjs.com/package/wechat-gateway-cli) 作为依赖拉进来。
代码、协议适配、测试门禁都在 `xiaquwan1001/wechat-gateway` 仓；本仓只保留发布面（`package.json`、转发 bin、
skill 拷贝与打包门禁）。

## 安装

```bash
# 推荐（Pi 用户）：装包 + skill，同时把 wechat-gateway-cli 作为依赖装上
pi install npm:pi-wechat-gateway

# 或任意环境直接装实现包（不带 Pi skill 的 pi 包声明）
npm i -g wechat-gateway-cli
```

装完后按实现包流程启动服务（命令名仍是 `wechat-gateway`，旧别名 `pi-wechat-gateway` 也保留）：

```bash
# `pi install` 不把 bin 目录加入 PATH：找不到命令时先用 ~/.pi/agent/npm/node_modules/.bin/wechat-gateway install
wechat-gateway install      # 写 systemd user 单元 + ~/.local/bin 符号链接并 enable
wechat-gateway login        # 首次扫码配对
wechat-gateway status       # heartbeatFresh=true 才算活着
loginctl enable-linger $USER
```

接入 MCP（写进 `~/.pi/agent/mcp.json` 的 `mcpServers`）：

```json
"wechat": { "command": "wechat-gateway", "args": ["mcp"] }
```

完整命令、退出码、MCP 工具参数与排障见 `wechat-gateway-cli` 包内 README / SKILL。

## 注意

- `wechat-gateway install` 生成的 systemd 单元指向实际实现包路径。若通过 `pi install` 安装，该路径在
  `~/.pi/agent/npm/node_modules/wechat-gateway-cli`；**卸载前先 `wechat-gateway uninstall`，再 `pi remove pi-wechat-gateway`**，
  避免残留单元指向已删除的依赖。
- 不要同时在 Pi settings 里安装 `wechat-gateway-cli`（同名 skill 会双载）；Pi 用户只装本包即可。
  全局 npm 安装时两者都提供 `wechat-gateway` bin，二选一，不要同时全局装。

## 开发/发布

- 本包 `dependencies.wechat-gateway-cli` 用 caret 范围，先发布实现包再发布本包（对应下限）。
- `skills/wechat-gateway/SKILL.md` 是 `wechat-gateway` 仓同名文件的拷贝；`npm test` 断言与依赖包逐字一致，
  实现包改 skill 时同批同步本文件。
