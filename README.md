# dshgo-connect-madao

把华为云**码道（CodeArts Agent）**接进 dsh-go：本机 OpenAI 兼容桥 + 原生状态条 / 面板。
需要 DSH 0.2.x / 0.3.x（≥ 0.2.1-rc.2，< 0.4.0）。

## 安装

```sh
dsh plugin --profile web add dshgo-connect-madao    # npm
dsh plugin --profile web add ./dshgo-connect-madao  # 本地目录
```

装完在「引擎」页重启一次。

## 配置

点输入框上方状态条 →「填写凭证」，填华为云 IAM 的 AK/SK，保存并验证。
也可以设 `MADAO_AK` / `MADAO_SK`，或写 `~/.config/dshgo-connect-madao/credentials.json`（600）。

## 使用

- 模型清单从网关实时拉取（上下文、输出上限、图片能力、倍率都按拉取结果），插件不再内置模型预设或默认值。
- 新拉到的模型**默认全部关闭**：打开面板点模型行启用，启用的模型才出现在选择器里；全部停用会移除 provider。
- 思考档位完全按网关实时声明：模型选择器里能选哪些档位由网关返回的 `thinking-variants` 决定；
  声明为空数组的模型没有思考档，插件不补默认档位。
- 流式、非流式、工具调用、图片和 usage 透传都支持。
- 每日签到默认自动领取（跨天补领，失败退避）。面板「切换自动签到」可关，关掉后仍可手动领。
- 点停止会取消发往码道的请求，不再消耗 token。

## 状态条

`码道 剩 …` 正常；`码道 可签到` 今日还没领到；`码道 就绪 · 额度异常` 能对话但额度接口报错；
`未就绪` / `自检失败` / `端口被占用` 见面板和凭证页。

## 需知

- 出问题先看凭证页的「最近错误」（带状态码），比状态条细。
- 断网、IAM 抖动、令牌过期都会自动重连 / 换 STS，一般不用重填。
- 桥只监听 `127.0.0.1:8766`，不要暴露到局域网。
- 卸载：`dsh plugin --profile web remove dshgo-connect-madao`；选择器里残留的
  「码道 CodeArts」在「设置 → 模型」里删 `madao-go` provider。
