# GAリリースチェックリスト（Stage 7）

- 最終更新: 2026-07-16

## 1. 事前確認

1. `cargo check` が成功
2. `cargo test` が成功
3. AEの公開MCP操作を手動確認（`list-ae-instances`, `run-bridge-test`, `run-jsx`, `get-results`）
4. Windows/macOS のインストーラ生成確認
5. 5 binary の OS 別 help を確認（Windows は `autostart` のみ、macOS は `service` のみ）
6. Windows は各 binary で `autostart install|start|status|stop|uninstall`、macOS は `service install|start|status|stop|uninstall` を確認
7. unsupported なサブコマンドと起動・停止未完了が成功終了しないことを確認
8. macOS archiveのstageとpkg展開後payloadにある5 binaryが、すべて`arm64`と`x86_64`を含むuniversal2であることを`lipo -archs`で確認

## 2. 署名・公証

signed modeでは、次の1〜6を確認する。

1. Windows署名済み（`.exe` / `.msi`）
2. macOSの5 universal2 binaryがDeveloper ID Applicationで署名され、`codesign --verify --strict --verbose=2`に成功
3. 最終pkgが別のDeveloper ID Installer identityで署名され、`pkgutil --check-signature`に成功
4. 署名済み最終pkgの`notarytool submit --wait`、`stapler staple`、`stapler validate`、`spctl --assess --type install`に成功
5. Application/Installer identity、binary 5件、最終pkg、公証submission IDを含む検証結果を保存
6. signed modeではunsigned artifactが混入していないことを確認
7. 一時的なunsigned例外では、OSごとに必須署名secretがすべて未設定であることを確認。同じOSのsecretが一部だけ設定された状態ではリリースしない
8. unsigned成果物では、該当asset名の`-unsigned`、リリースノートのGatekeeper / Microsoft Defender SmartScreen警告、Issue #31への参照を確認

## 3. ドキュメント

1. セットアップ手順更新
2. 移行ガイド更新
3. Runbook更新
4. 既知制約の明記
5. setup / Runbook / installer E2E が Windows autostart と macOS launchd を同じ意味で案内している

## 4. リリース実施

1. `vX.Y.Z` タグ作成
2. CI完了確認（installer-build / rc-release）
3. タグから作られたGitHub Releaseが下書きで、Windows・macOSの成果物が揃っていることを確認
4. 下記のApple Silicon確認に合格した下書きを、管理者がGitHubのReleases画面から手動で公開
5. Windows MSI の初回 install が autostart を暗黙に有効化しないこと、upgrade が既存 Run key を修復すること、通常 uninstall が daemon と Run key を除去することを確認
6. Windows/macOS artifactに`id-mcp`、InDesign Startup Script、専用installerが含まれ、macOS pkgがapplication側の`Scripts/Startup Scripts`へ固定bridgeを配置することを確認
7. Windows/macOS installerがCodex設定の不足MCP tableだけを追加し、既存tableを保持し、再実行しても重複しないことを確認
8. 専用InDesign installerのinstall/remove dry-runを確認し、固定bridge file以外を削除しないことを確認
9. unsigned modeでは、該当OSの全asset名が`-unsigned`で識別でき、リリースノートが未署名配布とOS警告を明記していることを確認

### Apple Siliconでの公開前確認

PRのmacOS CIはIntel版（`macos-15-intel`）で実行する。配布物は引き続き`arm64`と`x86_64`のuniversal2で生成する。Apple Silicon CIを戻す場合は、各workflowに残した`macos-15`を有効にし、同じ箇所の`macos-15-intel`を置き換える。

1. Apple SiliconのMacで、対象タグとビルドのコミットを照合し、署名モードを確認して下書きのmacOS `.tar.gz` と `.pkg` を取得する。ダウンロードしたファイルの`shasum -a 256`がGitHubの各assetのSHA-256（`gh release view <tag> --json assets`でも確認可）と一致することを確認する。
2. 対象タグのcheckoutで、macOS CIと同じ`cargo check --workspace --all-targets`、`/bin/bash ./scripts/tests/install-bridge-macos-bash32.sh`、`/bin/bash ./scripts/tests/test-macos-release-flow.sh`、`cargo test --workspace`を実行する。
3. アーカイブを試験用ディレクトリに展開し、同梱の5つのCLI（`ae-mcp`、`pr-mcp`、`ps-mcp`、`ai-mcp`、`id-mcp`）で`arch -arm64 ./<binary> --version`が成功することを確認する。`.pkg`は`pkgutil --expand-full`で展開し、payloadに同じ5 CLIが含まれることを確認する。署名済み成果物は「2. 署名・公証」の検証も行う。既存のAdobe環境へのインストールは、この確認には不要。
4. 成果物を差し替えた場合は手順1から確認し直す。すべて合格した場合だけ、管理者がその下書きをGitHub上で公開する。Actionsは既存の下書き・公開済みリリースを更新しない。

Macでのテストは本人が手動で起動する。個人のMacをrunnerに登録したり、GitHubから接続したりする工程はない。端末名、ユーザー名、ローカルパス、テストログ、署名資格情報を検証報告に載せる必要はない。

## 5. リリース後

1. 初期ユーザーの導入可否確認
2. 重大不具合（P1）監視
3. Hotfix要否判断
4. Issue #31でDeveloper ID / Authenticode署名への移行状況を追跡
