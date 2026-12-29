# white-album2-web

[English](README.md) · [日本語](README.ja.md) · **简体中文**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

适用于 **WHITE ALBUM 2 Extended Edition（白色相簿2 扩展版）** 的同人浏览器引擎与资源转换管线。

本仓库**不包含**任何游戏本体资源或翻译文本。你需要自备合法拥有的游戏本体（基于 Extended Edition + 特典盘测试构建），并在本地生成可游玩的文件（BYOA）。

<p align="center">
  <a href="https://files.catbox.moe/koohvj.png"><img src="https://files.catbox.moe/koohvj.png" alt="序章游玩画面" width="364" height="205"></a>
  <a href="https://files.catbox.moe/e2oyf2.png"><img src="https://files.catbox.moe/e2oyf2.png" alt="标题菜单" width="364" height="205"></a>
  <a href="https://files.catbox.moe/7f8iej.png"><img src="https://files.catbox.moe/7f8iej.png" alt="手机竖屏" width="95" height="205"></a>
</p>

## 快速开始

```sh
cd wa2-web
./play.sh --game-dir /path/to/game
# 或直接从光盘镜像构建：
./play.sh --image disc1.iso --image disc2.iso --i-own-the-game
```

该脚本会自动提取素材、构建剧本数据并启动本地 Web 服务器。更多选项请见 [ONECLICK.md](wa2-web/docs/ONECLICK.md)，手动管线请见 [wa2-web/README.md](wa2-web/README.md)。

如果没有游戏文件，直接构建 `wa2-web/web` 会启动一个无资源引擎演示（使用占位文本与 CSS 雪景背景）。如需加载独立托管的资源包，可在构建时设置 `VITE_PACK_URL`，或在运行时通过 URL 参数 `?pack=<url>` 指定（详见 [BYOA.md](wa2-web/docs/BYOA.md)）。

## 功能特性

实验性项目，核心目标是还原 PC 原版的游玩流程与分支路线：

- 完整阅读器：语音、前奏/循环 BGM、音效、CG、立绘、`.AMP` 色彩 LUT、天气/震动/日历演出、NovelMode、EroMode 语音过滤与可选字幕。
- 带日历日期的交互式流程图、防剧透隐藏模式与攻略指南。
- 可切换的游戏语言（支持日文原版与英文翻译，存档跨语言兼容）与独立的界面语言设置（English / 日本語 / 简体中文）。
- 支持导入 PC 原版存档（`save_XX.sav`、`save_Q.sav` 及 `Sys.sav` 全局已读/解锁记录），同时支持浏览器存档槽、快速存/读档与 JSON 导出/导入。
- 鉴赏模式：CG 画廊、音乐播放器与 24 处场景回想。
- 可通过 `tools/pack_site.py` 打包为纯静态离线站点（见 [PACKAGING.md](wa2-web/docs/PACKAGING.md)）。

已知问题与测试状态见 [QA.md](wa2-web/docs/QA.md)。

## 语言与翻译

首次开始游戏时可选择游戏剧本语言，之后随时可在设置中切换且不影响存档（与界面显示语言相互独立）：

- **日文原版**（可选：向 `tools/build.py` 传入 `--jp`；若未通过 `--jp-special` 提供日文 special_script.pak，特典内容将以英文显示）
- [MAO-TLs](https://github.com/MAO-TLs/white-album-2)（AI 英译，通过 `tools/build.py --mao` 构建）
- [TodokanaiTL](https://github.com/TodokanaiTL/WA2EnglishPatch)（人工英译，通过 `tools/build.py --alt` 构建）
- **关于中文剧本**：由于澄空学园 / CK-GAL 汉化包采用 `fon.pak` 点阵字库映射而非标准 UTF-8，且各汉化组未开放公开再分发授权，本仓库不内置或托管中文剧本资源包，中文玩家需自行在本地使用原版及个人合法资源进行转换。界面菜单已内置简体中文支持。

构建配置请见 [BYOA.md](wa2-web/docs/BYOA.md)，完整致谢见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 冒烟测试

在无头 Chromium 中端到端验证演示界面：

```sh
cd wa2-web/web && npm install && npm run smoke
```

可通过 `WA2_CHROME` 指定浏览器路径，或通过 `WA2_SMOKE_URL` 指向已运行的服务器。

## 致谢与许可

引擎与工具链代码采用 MIT 协议开源（[LICENSE](LICENSE)）。游戏本体资源与翻译文本不在开源协议覆盖范围内，详见 [LEGAL.md](wa2-web/docs/LEGAL.md) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

本作参考并交叉验证了 [galhack/WhiteAlbum2_iOS](https://github.com/galhack/WhiteAlbum2_iOS)（[Apache-2.0](LICENSES/Apache-2.0.txt)）的存档格式、LSCR 语义及视觉行为。其中的 33 项 CK-GAL 字形映射表与 24 行场景回想表引自该项目，其余引擎部分均为独立实现。
