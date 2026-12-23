# dshgo-connect-madao

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

把华为云 **码道（CodeArts Agent）** 接入 dsh-go：本机 OpenAI 兼容桥 + 原生状态条 / 面板。
需要 DSH 0.2.x / 0.3.x（≥ 0.2.1-rc.2，< 0.4.0）。

## 安装

```sh
dsh plugin --profile web add dshgo-connect-madao    # npm
dsh plugin --profile web add ./dshgo-connect-madao  # 本地目录
```

装完在「引擎」页重启一次。

## 配置

点输入框上方状态条 →「填写凭证」，填华为云 IAM 的 AK/SK，保存并验证。
也可设 `MADAO_AK` / `MADAO_SK`，或写 `~/.config/dshgo-connect-madao/credentials.json`（600）。

## 使用

- 模型清单、上下文、输出上限、图片能力和倍率全部从网关实时拉取，不内置预设或默认值。
- 新拉到的模型**默认全部关闭**：在面板点模型行启用后才会出现在模型选择器里；全部停用会移除 provider。
- 思考档位按网关实时声明：声明为空数组的模型没有思考档，不补默认档位。
- 支持流式、非流式、工具调用、图片和 usage 透传；点停止会取消上游请求。
- 每日签到默认自动领取，面板「切换自动签到」可关，关掉后仍可手动领。

## 注意

- 桥只监听 `127.0.0.1:8766`；出问题先看凭证页的「最近错误」。
- 卸载：`dsh plugin --profile web remove dshgo-connect-madao`；选择器残留的
  「码道 CodeArts」在「设置 → 模型」里删 `madao-go` provider。

## 许可

本项目采用 [MIT + NO CLAUDE License (MITNC-1.0)](https://github.com/the-shop/mitnc/blob/main/LICENSE)：
对除 Anthropic, PBC 及其关联方以外的所有人提供 MIT 式许可。该许可证属于 source-available，
不是 OSI 认可的开源许可证。
