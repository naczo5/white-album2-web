# white-album2-web

[English](README.md) · **日本語** · [简体中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**WHITE ALBUM 2 Extended Edition** 向けのファンメイド Web エンジンおよびアセット変換パイプラインです。

本リポジトリにはゲームデータや翻訳ファイルは一切含まれていません。ご自身で正規購入したゲーム本体（Extended Edition + 特典ディスク環境で検証）を用意し、ローカルでプレイ用ファイルをビルドして使用します（BYOA）。

<p align="center">
  <a href="https://files.catbox.moe/koohvj.png"><img src="https://files.catbox.moe/koohvj.png" alt="序章のプレイ画面" width="364" height="205"></a>
  <a href="https://files.catbox.moe/e2oyf2.png"><img src="https://files.catbox.moe/e2oyf2.png" alt="タイトル画面" width="364" height="205"></a>
  <a href="https://files.catbox.moe/7f8iej.png"><img src="https://files.catbox.moe/7f8iej.png" alt="スマートフォン版のプレイ画面" width="95" height="205"></a>
</p>

## クイックスタート

```sh
cd wa2-web
./play.sh --game-dir /path/to/game
# ディスクイメージからビルドする場合:
./play.sh --image disc1.iso --image disc2.iso --i-own-the-game
```

上記スクリプトでアセット抽出・シナリオデータ生成・ローカルサーバー起動まで自動で行われます。詳細は [ONECLICK.md](wa2-web/docs/ONECLICK.md) や [wa2-web/README.md](wa2-web/README.md) を参照してください。

ゲームファイルなしでも `wa2-web/web` をビルドすると、オリジナルのプロースと CSS 背景によるアセット不要のデモが起動します。外部ホストされたパックを読み込む場合は、ビルド時に `VITE_PACK_URL` を設定するか、実行時に `?pack=<url>` を渡してください（詳細は [BYOA.md](wa2-web/docs/BYOA.md)）。

## 主な機能

PC 版とのゲームプレイおよびルート再現性を最優先に実装しています:

- フルリーダー: ボイス、イントロ/ループ対応 BGM、SE、CG、立ち絵、`.AMP` カラー LUT、天候・画面揺れ・カレンダー演出、NovelMode、EroMode ボイスフィルター、任意字幕対応。
- カレンダー日付付きインタラクティブフローチャート（ネタバレ防止モード・攻略ガイド付き）。
- 切り替え可能なゲーム言語（日本語原作 / 英語翻訳。セーブデータは言語間で互換性維持）および UI 言語設定（English / 日本語 / 简体中文）。
- PC 版ネイティブセーブ取り込み（`save_XX.sav`、`save_Q.sav`、`Sys.sav` のグローバル既読・達成状況）に加え、ブラウザスロット・クイックセーブ・JSON エクスポート/インポートに対応。
- エクストラ: CG ギャラリー、音楽プレイヤー、24 シーン回想モード。
- `tools/pack_site.py` によるポータブル静的ビルド（[PACKAGING.md](wa2-web/docs/PACKAGING.md)）。

既知の課題とテスト状況は [QA.md](wa2-web/docs/QA.md) にまとめています。

## 言語・翻訳

初回起動時にゲーム言語を選択でき、その後いつでも設定画面からセーブデータを保ったまま切り替えられます（UI 表示言語とは独立して設定可能）:

- **日本語（原作）**（オプション指定: `tools/build.py --jp`。`--jp-special` で日本語版 special_script.pak を渡さない場合、スペシャルコンテンツは英語表示になります）
- [MAO-TLs](https://github.com/MAO-TLs/white-album-2)（AI 英訳、`tools/build.py --mao` で生成）
- [TodokanaiTL](https://github.com/TodokanaiTL/WA2EnglishPatch)（有志英訳、`tools/build.py --alt` で生成）

セットアップ手順は [BYOA.md](wa2-web/docs/BYOA.md)、クレジットは [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。

## スモークテスト

ヘッドレス Chromium でデモ UI を E2E 検証するには:

```sh
cd wa2-web/web && npm install && npm run smoke
```

ブラウザバイナリを指定する場合は `WA2_CHROME`、起動済みサーバーをテストする場合は `WA2_SMOKE_URL` を設定してください。

## クレジット・ライセンス

エンジンおよびツール群のコードは MIT ライセンスです（[LICENSE](LICENSE)）。ゲームアセットおよび翻訳データは対象外です。詳細は [LEGAL.md](wa2-web/docs/LEGAL.md) と [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。

セーブ形式、LSCR 仕様、演出挙動の参照およびクロスチェックには [galhack/WhiteAlbum2_iOS](https://github.com/galhack/WhiteAlbum2_iOS)（[Apache-2.0](LICENSES/Apache-2.0.txt)）を利用しています。33 件の CK-GAL グリフマップおよび 24 行のシーン回想テーブルは同プロジェクトから引用し、その他のエンジン部分は独自実装です。
