# macOS AE 26.5: CEP WebSocket PoC

この試作は隔離検証向けです。通常のStartup bridgeは既定のままです。直通モードが配送できるのは引数なしの `listCompositions` だけで、任意JSX、レンダー、その他の書込み系コマンドはbrokerで拒否します。既存のAEツールを使い、新しいMCP APIは追加しません。

## 隔離Macでの準備

1. 制作に使わないMac／AE 26.5環境と試験用プロジェクトを用意します。AEのScriptsはアプリ配置に属するため、OSの別ユーザーだけでは通常AEのScriptsを隔離できません。
2. このブランチの `ae-mcp` を `cargo build -p ae-mcp` でビルドし、次の設定を隔離環境用に作ります。パスは例なので、実際のホームに合わせます。CEPはこの利用者の `~/Library/Application Support/ae-mcp-cep-poc/connection.json` を読みます。

   ```toml
   daemon_addr = "127.0.0.1:48655"
   ae_transport = "cep-websocket"

   [bridge]
   root_dir = "/Users/poc/Library/Application Support/ae-mcp-cep-poc"
   command_file = "/Users/poc/Library/Application Support/ae-mcp-cep-poc/ae_command.json"
   result_file = "/Users/poc/Library/Application Support/ae-mcp-cep-poc/ae_mcp_result.json"
   ```

   `command_file` / `result_file` は既存設定形式の必須項目ですが、PoCはこの2ファイルを使いません。

3. 隔離AEの `Scripts/ScriptUI Panels/` にこのブランチの `src/scripts/mcp-bridge-auto.jsx` を配置し、`src/aftereffects/cep/ae-mcp-websocket-poc/` を検証ユーザーの `~/Library/Application Support/Adobe/CEP/extensions/` に配置します。元のファイルを保全し、対象AEだけの `Scripts/Startup/mcp-bridge-startup.jsx` をStartup外へ退避します。変更前に未確定要求がないことを確認します。署名済み配布は対象外です。CEPの未署名開発設定とAEのファイルアクセス許可が必要な場合は、許可済みの隔離環境でのみ設定します。
4. `ae-mcp --config <設定ファイル> serve-daemon` を起動します。同じ設定を渡した `ae-mcp --config <設定ファイル> serve-stdio` をMCPクライアントに接続します。GUIアプリは不要です。brokerとCEPは同じ版を使います。トークンを含む `connection.json` はbrokerが生成するので、共有しないでください。旧PoCから切り替わる際、brokerは旧トークンを置換します。

### ローカル接続の信頼範囲

AE直通では双方が接続ごとに新しい乱数を用い、役割・両方の乱数・AE instance／runtime・CEP sessionに結び付けたHMAC-SHA256を検証してから、要求の配送と結果の回収を許可します。トークン値はWebSocketにもJSXにも渡しません。PS・Premiereの認証は変更していません。

これは同一マシンの `127.0.0.1` と、同じ利用者が保護する設定・台帳を前提にしたPoCです。`ws://` は通信を暗号化せず、active relayによる接続の中継・改変や、利用者権限でトークンを読めるプロセスからは保護しません。外部公開・ポート転送・別ユーザーへの設定共有を前提にしません。

## 確認

- AE先起動・broker先起動を各5回試します。パネルを開かずに `list-ae-instances` が1件を返すことを確認します。`cep-connected` と `lastHeartbeatAt` は通信の観測で、`lastHostResponseAt` は照合済みの結果をbrokerが保存した時刻です。どちらもAEが現在すぐ応答できることを示しません。起動に失敗した場合は自動でtimerへ戻りません。
- 試験プロジェクト上で、既存の `run-script` を `{"script":"listCompositions","parameters":{}}` で1回呼びます。結果のコンポと試行IDを確認します。任意JSXやレンダーは直通で受け付けません。
- 変更前後で同じUIのカスタムカーソルを60秒比較します。隔離rootに `registry/` と `instances/<id>/request-receipts/` の記録はできます。`ae_command.json`、`ae_mcp_result.json`、`heartbeat.json` は作りません。

## 停止と切り戻し

明示停止されたJSX入口をCEPは起動し直しません。照合済みの開始前拒否は、broker再起動後も同じAE runtimeへの配送を止めます。明示再開は、拒否の原因を解消し、未確定の要求がないことを確認したうえで、隔離AEとそのbrokerを通常再起動します。切り戻す場合は受付を止め、結果の回収または元の入口が今後実行できないことを確認してから、CEPを無効化し、保全したRuntime・Startupと設定を戻して対象AEを通常再起動します。

ソケット切断時に再送するのは同じCEP sessionが保持する結果だけです。CEPを再ロードした場合の台帳からの自動回収は未実装で、記録は残ります。異なるAEやsessionへの命令の再送はしません。PoC brokerは起動ごとに1インスタンスを対象とするため、別のAEプロセスで試す場合はbrokerも起動し直します。
