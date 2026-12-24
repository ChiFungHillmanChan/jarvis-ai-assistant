# JARVIS Infra (AWS CDK)

Cloud control plane for JARVIS. Deploys to account `759626151650` in `ap-southeast-1`.

## Stacks

- `Jarvis-<env>-Auth` -- Cognito user pool (managed login, Google IdP, account-link trigger) + KMS CMK
- `Jarvis-<env>-Data` -- S3 sync bucket + DynamoDB user meta + plugin registry + JARVIS AI tables (usage, period, grants, config, credits)
- `Jarvis-<env>-Observability` -- CloudWatch dashboard + budget alarms + SNS
- `Jarvis-<env>-Payment` -- control-plane HTTP API: Stripe webhook, JWT-authorised `/checkout`, `/portal`, `/me`, `/topup`, `/usage` and `/billing/history`; scheduled credit maintenance and its alarms
- `Jarvis-<env>-Registry` -- signed model registry: private S3 bucket, GitHub OIDC publisher role, public `GET /v1/registry` on the Payment stack's HTTP API (dev and prod only)
- `Jarvis-<env>-AiProxy` -- JARVIS AI: streaming Lambda Function URL (`POST /v1/converse`) that relays to Bedrock, with the limits table, alarms, and that env's own Bedrock budget and kill switch

`<env>` is one of `sandbox` / `dev` / `prod`.

## First-time setup

Pre-req: `jarvis-cdk-deployer` IAM user with admin policy（root account 開）。Local profile `jarvis-deploy` configured.

Google sign-in needs a Secrets Manager secret before the Auth stack deploys:
`jarvis/<env>/google-login` = `{"clientId": "...", "clientSecret": "..."}` from a Google
Cloud **Web application** client whose redirect URI is
`https://jarvis-automation-<env>.auth.ap-southeast-1.amazoncognito.com/oauth2/idpresponse`.
Keep that client in a project with only `openid email profile` scopes, published to
Production -- not in the Gmail project, whose Testing status caps users at 100.

```bash
cd infra
npm install
npm run build

# Bootstrap once per account/region
npm run bootstrap

# Deploy sandbox first to test (multi-stack app: name the stack).
# Every cdk command needs the three Stripe ids first: see "Stripe id 與合成" below.
npx cdk deploy --context env=sandbox --profile jarvis-deploy Jarvis-sandbox-Payment
```

## 預估 monthly cost (sandbox / dev)

| Resource | Cost |
|----------|------|
| KMS CMK | $1 |
| S3 (5GB free tier) | $0 |
| DynamoDB pay-per-request (low traffic) | <$1 |
| Cognito (free tier 50k MAU) | $0 |
| SNS + budgets | $0 |
| CloudWatch dashboard | $3 |
| **Total** | **~$5/mo per env** |

Activate credits cover this 100x.

## Destroy sandbox

```bash
npm run destroy:sandbox
```

`prod` stack 唔可以 destroy（KMS + S3 + DynamoDB removalPolicy = RETAIN）。

## Outputs

After deploy, outputs 寫入 `cdk.out/<stack>.out.json`. Tauri build script reads:
- `UserPoolId`, `UserPoolClientId` -> Cognito SDK config
- `DataKeyArn` -> envelope encryption client
- `SyncBucketName` -> sync target

See `scripts/sync-cdk-outputs.sh`.

## Releases bucket (public read)

The `jarvis-releases` bucket (`ap-east-1`, account 759626151650, separate from
the CDK stacks above) holds the signed DMG + updater tarball. `scripts/release.sh`
uploads there via the `jarvis-release-bot` profile.

**This is already configured** — the bucket has a scoped public-read policy (the
one mirrored in `releases-bucket-policy.json`: public `s3:GetObject` on the DMG /
tarball / `.sig` / `latest.json` only, no listing or writes) and Block Public
Access allows it (`BlockPublicPolicy=false`). Nothing to do for a normal release;
`release.sh` just uploads and the objects are publicly downloadable.

Re-apply the policy only if it is ever lost (use the `jarvis-deploy` profile,
which has bucket-policy permissions; `jarvis-release-bot` is upload-only):

```bash
aws s3api put-bucket-policy --bucket jarvis-releases \
  --policy file://infra/releases-bucket-policy.json \
  --profile jarvis-deploy
```

The update *manifest* (`latest.json`) that the app reads is NOT here — it is
served publicly from the website at `https://jarvis-automation.com/latest.json`.
This bucket only serves the binaries (and an optional mirror of the manifest).

## 模型註冊表（Registry stack）

`Jarvis-<env>-Registry` 提供 `registry/registry.json`（見 repository 根目錄的 `registry/README.md` 及 `registry/schema.json`）的發佈位置及讀取端點。註冊表是公開資料，**絕不可包含任何金鑰、密碼、憑證或使用者資料**。只有 dev 及 prod 有這個 stack；sandbox 沒有（`infra/scripts/resume.sh` 會不經批准部署 sandbox 的所有 stack）。

- **Bucket** `jarvis-registry-<env>-<account>`：私人、S3 管理加密、只接受 TLS、啟用版本控制；舊的 `latest.json` 版本一年後到期。prod 刪除 stack 時保留 bucket。
- **發佈角色** `jarvis-<env>-registry-publisher`：只信任 GitHub OIDC，`sub` 必須為 `repo:ChiFungHillmanChan/jarvis-ai-assistant:environment:registry-<env>`；權限只有 `registry/*` 的 `s3:GetObject`、`s3:PutObject`，以及前綴 `registry/` 的 `s3:ListBucket`。repository 由 `cdk.json` 的 `jarvis.githubRepo` 設定。GitHub OIDC provider 每個帳戶只可有一個，由擁有人在 CDK 以外建立一次（見 `registry/README.md`）。
- **讀取 Lambda** `jarvis-<env>-registry-read`：Node.js 24、256 MB、5 秒；只可讀取 `registry/latest.json`。
- **路由** `GET /v1/registry`：加在 Payment stack 的 HTTP API 上，不需登入。API id 取自 Payment stack 現有的 export `Jarvis-<env>-ApiBaseUrl`，因此 Payment stack 的範本不變；但部署 Registry stack 前，該 env 的 Payment stack 必須已部署。Registry stack 存在期間，CloudFormation 不容許更改或刪除這個 export：日後 Payment stack 的改動如須替換該 API，要先改動或移除 Registry stack。路由沿用 `$default` stage 的全域限流（每秒 10 次、burst 20）。
- **獨立 stack 而非加入 Data stack**：路由在 Payment stack 的 API 上，而 Payment 已依賴 Data，由 Data 加路由會形成循環依賴；把 CI 可寫入的公開內容與使用者資料的 stack 分開，亦令發佈角色的影響範圍一目了然。

### 讀取端點契約

| 情況 | 回應 |
| --- | --- |
| 已發佈 | `200`，body 為 `latest.json` 的原始位元組（`Content-Type: application/json`），`X-Registry-Signature`（base64 Ed25519 簽章）、強 `ETag`、`Cache-Control: public, max-age=300` |
| `If-None-Match` 相符（包括 `W/` 及 `*`） | `304`，沒有 body，附相同 `ETag` 及 `Cache-Control` |
| 未有發佈內容、object 沒有有效簽章，或任何讀取錯誤 | `503` `{"error":"registry_unavailable"}`，`Cache-Control: no-store`；記錄只寫錯誤名稱，不寫 stack trace |

簽章保存在 `latest.json` 的 object metadata（`signature`、`version`），一次讀取即取得互相對應的內容與簽章；bucket 內另有 `registry/latest.json.sig` 及每個版本的 `registry/v<version>.json`、`.sig`。讀取端須先以 App 內置的公鑰驗證收到的原始位元組，然後才解析。

### 部署

```bash
cd infra && npm ci && (cd lambda/registry && npm ci) && npm run build
npx cdk diff --profile jarvis-deploy --method template --context env=dev --context allowMissingStripeIds=true --exclusively Jarvis-dev-Registry
caffeinate -i npm run deploy:dev -- --context allowMissingStripeIds=true --exclusively Jarvis-dev-Registry
```

每個 cdk 指令都會合成 Payment stack，所以即使只部署 Registry，亦須提供三個 Stripe id，或明確表示該環境沒有（見下文「Stripe id 與合成」）。dev 現時沒有 Stripe id，所以上面兩行加上 `--context allowMissingStripeIds=true`；prod 必須先匯出三個 id，不可使用這個選項。

**不可省略 `--exclusively`**：省略時，CDK 會先以本機的 checkout 部署 Registry 所依賴的 Auth、Data 及 Payment stack，Payment stack 會以這次指令所給的 Stripe id 覆蓋現有的值。`deploy:dev` 是現有部署腳本（`jarvis-deploy` profile；`jarvis` profile 無權使用 CloudFormation）。`cdk diff` 會連接 AWS，因此必須明確指定 profile，以免使用預設憑證；`--method template` 只比較範本，stack 未存在時不會留下 `REVIEW_IN_PROGRESS` 的空 stack。`caffeinate -i` 令 Mac 在部署期間不會因閒置而進入睡眠。GitHub 的設定及次序（environment 須在部署此 stack 之前建立，然後才是簽署用的 secret 及變數）見 `registry/README.md` 的「首次設定」。

只在本機合成範本、不應連接 AWS 時（例如驗證此 stack），使用以下形式。它清除所有 AWS 憑證來源，並關閉 CDK CLI 的遙測及通告下載；否則 CLI 會以預設 profile 向 STS 查詢帳戶（`sts:GetCallerIdentity`），並向 AWS 營運的端點傳送遙測及下載通告：

```bash
mkdir -p /tmp/no-aws && : > /tmp/no-aws/config && : > /tmp/no-aws/credentials
env -u AWS_PROFILE -u AWS_DEFAULT_PROFILE -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN \
  AWS_CONFIG_FILE=/tmp/no-aws/config AWS_SHARED_CREDENTIALS_FILE=/tmp/no-aws/credentials \
  AWS_EC2_METADATA_DISABLED=true CDK_DISABLE_CLI_TELEMETRY=true \
  npx cdk synth --no-notices --context env=dev --context allowMissingStripeIds=true
```

## 付款設定與 sandbox 驗證（2026-09-23；live 未啟用）

付款 handler 沿用 Stripe SDK 17 與 API `2025-02-24.acacia`。本輪 `Jarvis-sandbox-Payment` 已部署，CloudFormation 狀態為 `UPDATE_COMPLETE`；sandbox API 為 `https://k2jn2wsgee.execute-api.ap-southeast-1.amazonaws.com`。正式 live 付款未啟用。本輪已完成原生 QA/debug App 的 sandbox 付款與自動更新方案驗收；這不等同正式 DMG 或 live 收款驗收。

已對真正 sandbox endpoint 驗證以下結果；沒有建立 App 使用者或修改 DynamoDB：

| 請求 | 實測結果 |
| --- | --- |
| 匿名 `GET /me` | HTTP 401 `Unauthorized` |
| 匿名 `POST /checkout` | HTTP 401 `Unauthorized` |
| 匿名 `POST /portal` | HTTP 401 `Unauthorized` |
| Webhook 缺少簽章 | HTTP 400 `missing_signature_or_body` |
| Webhook 錯誤簽章 | HTTP 400 `invalid_signature` |

AWS 唯讀核對確認三條帳戶路由均使用 JWT authorizer 及 `openid` scope；Webhook 不使用 JWT，由 handler 驗證 Stripe 簽章。`$default` Stage 的全域限流為每秒 10 次、burst 20；`POST /checkout` 與 `POST /portal` 各為每秒 2 次、burst 5。Stage 現已明確依賴這兩條路由，避免在路由尚未建立時套用 `RouteSettings`。

Checkout、Webhook、Portal 及 `/me` Lambda 均為 `Active`／`Successful`，使用 Node.js 24、256 MB；前三者 timeout 10 秒，`/me` 為 5 秒。已核對部署值：Pro `price_1TUsAuJCG4qg3rNcZVpOopcD`、Team `price_1TUsAwJCG4qg3rNcPY3YJiOB`；Checkout 與 Portal 使用專用 configuration `bpc_1UIu72JCG4qg3rNcRFPWhof9`。目前 sandbox Portal 提供發票、付款方式及期末取消管理，未開放方案切換。

新 restricted test key 已用合成客戶驗證 14 個 Stripe API 操作回傳 HTTP 200，涵蓋 Price／Product 讀取、Customer、未完成的 Checkout、Portal 及 Subscription／Invoice 列表。不存在合成 Subscription／Invoice ID 的 retrieve 回傳預期 HTTP 404；這項權限探測本身沒有完成付款。測試 Checkout 沒有完成付款，隨後已過期；這次建立的合成客戶亦已刪除。金鑰及原始 API 回應沒有寫入紀錄。


後續原生 QA/debug App 已使用既有 Google 帳戶登入，透過 Stripe hosted Checkout 以官方 `4242` 測試卡成功付款。Stripe Checkout 狀態為 `complete`／`paid`、`livemode=false`；官網中文成功頁正常顯示，App 自動由 Free 更新為 Pro 並顯示已確認付費方案。此流程使用 sandbox test mode，沒有真實扣款。

唯讀資料核對確認測試 customer `cus_VJXV69BBtwhrUT` 只對應一列 user-meta，`tier=pro`、`subscriptionStatus=active`，訂閱 `sub_1UIuRsJCG4qg3rNcvqIuFepL` 與該次 Checkout 完全相符。最後處理事件為 `evt_1UIuU5JCG4qg3rNc9glKRMn6`，資料更新時間為 `2026-09-23T18:01:35.455Z`。驗證沒有輸出 email、Cognito 身份或 JWT，亦沒有更改該測試訂閱。

`17:42–18:02 UTC` 的 Webhook Lambda 紀錄共 10 次完成執行，最長 1,904.41 ms，沒有 `ERROR`、timeout 或 `Billing operation failed` 紀錄；Lambda `Errors` 指標三個資料點總和為 0。目前沒有逐次 HTTP 回應碼日誌，因此這些數字不能代表每個 Webhook 都回傳 200；本次付款成功同步的證據是 Stripe 付款狀態、DynamoDB 對應資料及 App 自動更新三者一致。

- Checkout 與 webhook 共用 `STRIPE_PRO_PRICE_ID`、`STRIPE_TEAM_PRICE_ID`。CDK 接受 `stripeProPriceId`、`stripeTeamPriceId` context，亦接受同名環境變數；缺少時合成會停止（見下文「Stripe id 與合成」）。只有明確 `ENV=sandbox` 可回退至既有測試 ID；`dev`／`prod` 缺少有效設定會拒絕建立 Checkout。切換 Stripe 帳戶必須更新兩個價格 ID、Secrets Manager 的 API key／webhook secret，以及帳戶對應的 customer 資料；不能把舊帳戶 customer ID 原樣用於新帳戶。
- `STRIPE_PORTAL_CONFIGURATION_ID`（CDK context：`stripePortalConfigurationId`）指定 JARVIS 專用 Portal 設定，避免共用帳戶的其他產品出現在方案管理中。只有 sandbox 可省略並使用帳戶預設；其他環境缺少此值會拒絕開啟 Portal。Portal 中可升降級的產品、取消方式及按比例收費規則須由擁有人在 Stripe 設定，本輪沒有替使用者決定。
- `TRIAL_DAYS`（CDK context：`trialDays`，預設 28，只接受 1 至 730 的整數）是首次訂閱 **Team** 的免費試用日數；更改只需重新部署 Payment stack，毋須發佈 App。**Pro 沒有免費試用**（2026-12-04 創辦人決定，`trial.ts` 的 `PRO_TRIAL_DAYS = 0`），不論 `TRIAL_DAYS` 為何；`/me` 的 `trialDays` 是 App 付費牆的 Pro 方案，所以一律是 0。
- Stripe restricted key 另需 **Promotion Codes: Read**，App 內「我有優惠碼」才可查核優惠碼。
- JWT 驗證後的 `POST /checkout` 接受 `{tier, locale?, code?}`，`POST /portal` 接受 `{locale?}`，身份只取已驗證的 `sub`。`locale` 只使用 `en` 或 `zh-HK`，其餘預設 `en`。成功回傳 `{url, session_id}`；已有訂閱的 Checkout 會回 Portal 並包含 `already_subscribed: true`；未能識別或被拒絕的 `code` 回 `400 invalid_code`；`TRIAL_DAYS` 設定無效時回 `503 billing_trial_not_configured`。
- Webhook 必須訂閱 `checkout.session.completed`、`checkout.session.async_payment_succeeded`、`checkout.session.async_payment_failed`、`customer.subscription.created`、`customer.subscription.updated`、`customer.subscription.deleted`、`customer.subscription.paused`、`customer.subscription.resumed`、`invoice.paid`、`invoice.payment_failed`。增值額度另需 `refund.created`、`refund.updated`、`refund.failed`、`charge.dispute.created`、`charge.dispute.closed` 五個事件（見下文「增值額度」；未加入前，退款及爭議不會反映在額度上）。請使用上述 API 版本的 endpoint，簽章 secret 必須與 endpoint 配對；事件的原始 body 不能先重新編碼。
- API key 需能讀取 customer、subscription、invoice、Checkout Session，並建立 customer／Checkout／Portal Session 及 expire Checkout Session。Lambda 的 Portal IAM 只讀取 user-meta 與 Stripe secret；Checkout／webhook 可更新 user-meta 的 billing 欄位及 lease。
- Checkout 以每帳戶 120 秒 lease 配合穩定 Stripe 冪等鍵串行處理；`billing_busy` 或 `billing_checkout_processing` 的 409 表示稍後重試。AWS 寫入失敗後會保存 attempt，優先回復已建立的 customer／session。Stripe 明確拒絕建立（金鑰失效、權限不足、請求無效、被節流；HTTP 409 不算）時，該次 attempt 的標記會即時清除，帳戶下次可以重新付款；網絡錯誤或逾時不算明確拒絕，標記會保留以便回復。未能確認的 customer attempt 超過 23 小時後不再回 503，改為自動核對：以當時的電郵在 Stripe 列出 customer，只接納 `metadata.userId` 及 `metadata.project` 都相符的那一個；找不到便開始新的 attempt。超過 23 小時而從未記下 session id 的 checkout attempt 會被清除，然後先使該 customer 所有未完成的 session 到期、再次列出訂閱，才建立新的 session。不要人手刪除 attempt 再付款。已知 session 正常到期或訂閱取消後可重新付款。
- Webhook 不使用事件時間排序或事件中的舊 tier；每次重讀當前 Stripe 狀態並核對 customer／user。重送只重新寫入當前狀態，不建立付款；讀取、身份核對、鎖或寫入失敗回非 2xx，供 Stripe 重試。`past_due` 保留既有寬限政策；首次非同步付款未完成不授予付費 tier。付費版 App 現已加入付費牆：帳戶未達 Pro 或 Team（包含試用期）前會擋在牆前。

後續已部署 Stripe hosted locale 修正；新 Checkout／Portal session 使用 `en`／`zh-HK`。新付款嘗試持久保存 `checkoutStripeLocale`，舊嘗試恢復時維持省略該參數，避免改變 Stripe 冪等請求。部署只更新三個 billing Lambda 程式；部署後 CDK diff 為 0，Auth／Data 沒有部署。

最新 `npm test` 為 41 passed／0 failed，包含真正 handler 的本機 AWS／Stripe mock 與真實 CDK 合成範本的路由依賴測試；測試不載入憑證或發出 API 請求。TypeScript 建置及 `git diff --check` 通過。原生 App 的 Portal 期末取消、重啟後重新登入取得 Pro，以及新版 Portal 繁體中文介面均已實測。第一筆付款早於 locale 修正，新中文 Checkout session 尚待另行驗收。

Stripe 投遞紀錄補充：並行通知曾收到 HTTP 409 `billing_busy`；`invoice.paid` 及後續訂閱更新為 HTTP 200。手動重送同一 `checkout.session.completed` 及 `customer.subscription.created` 事件均回傳 HTTP 200。唯讀核對仍只有一筆測試訂閱，期末取消設定不變。歷史錯誤比例包含這些重試，不應把 Lambda Errors=0 說成所有通知首次都成功。正式 DMG、live 付款及其他異常流程仍需驗收。

### Stripe id 與合成

Payment stack 的三個 Stripe id 不在程式碼庫內，每次合成時由指令提供：

| CDK context | 環境變數 | 格式 |
| --- | --- | --- |
| `stripeProPriceId` | `STRIPE_PRO_PRICE_ID` | `price_` 開頭 |
| `stripeTeamPriceId` | `STRIPE_TEAM_PRICE_ID` | `price_` 開頭 |
| `stripePortalConfigurationId` | `STRIPE_PORTAL_CONFIGURATION_ID` | `bpc_` 開頭 |

`bin/jarvis.ts` 每次執行都會建立該環境的全部 stack，所以**任何 cdk 指令（`synth`、`diff`、`deploy`，包括以 `--exclusively` 指定其他 stack，以及 `npm run deploy:*`、`scripts/resume.sh`）都必須提供這三個值**。缺少任何一個，或值的格式不對，合成會立即停止並列出欠缺的名稱，不會產生範本，亦不會連接 CloudFormation。以往缺少時會以空字串部署，令 checkout、webhook 及 portal 現有的 id 被清空。

部署前，先以唯讀指令讀出該環境現正使用的值並匯出（把 `ENV_NAME` 改為 `sandbox`、`dev` 或 `prod`）：

```bash
ENV_NAME=sandbox
live() { aws lambda get-function-configuration --profile jarvis-deploy --region ap-southeast-1 --function-name "jarvis-$ENV_NAME-$1" --query "Environment.Variables.$2" --output text; }
export STRIPE_PRO_PRICE_ID="$(live stripe-checkout STRIPE_PRO_PRICE_ID)"
export STRIPE_TEAM_PRICE_ID="$(live stripe-checkout STRIPE_TEAM_PRICE_ID)"
export STRIPE_PORTAL_CONFIGURATION_ID="$(live stripe-portal STRIPE_PORTAL_CONFIGURATION_ID)"
```

讀到的值是空的，或變數不存在（aws 會輸出 `None`）時，合成同樣會停止。更換 Stripe 帳戶時才改用新帳戶的 id，並以 `--context` 或環境變數提供。

增值面額的 Price id 是第四項設定，但**不屬於上述必須提供的三個值**：

| CDK context | 環境變數 | 格式 |
| --- | --- | --- |
| `stripeTopUpPriceIds` | `STRIPE_TOPUP_PRICE_IDS` | `<港元面額>=<price id>`，以逗號分隔，例如 `50=price_a,100=price_b,200=price_c` |

沒有提供時合成照常完成，topup 及 webhook 兩個函式的 `STRIPE_TOPUP_PRICE_IDS` 會是空字串：`POST /topup` 回應 503 `topup_prices_not_configured`，不會建立任何付款；webhook 收到已付款的增值時回應非 2xx，Stripe 會持續重送，直至設定部署為止。有提供但格式不對時，合成會停止。**已設定的環境其後每次部署 Payment stack 都要再提供這個值**，否則它會被空字串取代、增值即時停售；部署前可用上文的 `live stripe-topup STRIPE_TOPUP_PRICE_IDS` 讀出現有的值。面額必須與設定列的 `topUpPacksHkd` 完全對應：任何一個面額欠缺 Price id，全部面額一併停售。

prod（live 模式）三個面額的 Price id 如下，只在部署 prod 時以 context 或環境變數提供，不寫入程式碼：

```bash
export STRIPE_TOPUP_PRICE_IDS='50=price_1UiErVFnOSzNPaYKHvNeOZWI,100=price_1UiErVFnOSzNPaYKr2fGCH8y,200=price_1UiErWFnOSzNPaYKTRDTX6z0'
```

sandbox 使用 test 模式，須另行在 test 模式建立三個港元一次性 Price（HK$50、HK$100、HK$200），不能使用上面的 live id。

只有尚未設定 Stripe id 的環境可以明確略過檢查：加上 `--context allowMissingStripeIds=true`，三個值會以空字串部署。dev 現時屬於這種情況。sandbox 及 prod 已有 id，不應使用這個選項。只在本機合成範本、不作部署時，亦可使用它。

`scripts/resume.sh` 不帶任何 Stripe context，所以執行前必須先匯出上述三個環境變數，否則第 1 步會在合成時停止，其後各步都不會執行。它的最後一步（強制 Lambda 冷啟動）會先讀出函式現有的全部環境變數，只更改 `SECRET_VERSION` 後寫回，不再以固定的清單取代整組變數。

## JARVIS AI 用戶端合約（`POST /v1/converse` 及 `GET /me` 的 `jarvisAi`）

本節是桌面程式所依據的合約，內容與 `lambda/ai-proxy/` 及 `lambda/me/` 的程式碼一致。金額一律是整數微美元（micros，1,000,000 = US$1），而且是**已收費金額**（AWS 成本 × 收費倍數，現時是 2），不是成本。

### 與 `origin/feat/jarvis-ai-credits`（PR #24）相比，合約有以下改變

事件名稱、欄位名稱、錯誤代碼及 HTTP 狀態碼全部沒有改變。改變的只有：

1. **工具上限**：`tools.tools` 由最多 16 個改為最多 40 個。
2. **自動試用**：已登入而從未有任何授權的用戶，第一次呼叫 `POST /v1/converse` 或 `GET /me` 時，伺服器會自動建立一筆試用授權（額度及日數見設定列）。**自動試用預設關閉**（`autoTrialCreditMicros` 為 0）：只有在該環境的設定列開啟時才會發生；免費額度改由創辦人逐個批准授出，見「JARVIS AI 營運」的「批准用戶的免費額度」。以往這類用戶會得到 402 `not_entitled`，以及 `jarvisAi.entitled: false`。
3. **試用授權的計算期**：試用授權（`state: "grant_trial"`）的用量按整筆授權的有效期計算，不再按香港曆月計算。所以 `jarvisAi.periodKey` 及 `done.period.key` 的值是 `g<grantId>`（自動試用是 `gauto-trial`），不再是 `mYYYY-MM`；`jarvisAi.periodEndsAt` 是試用到期時間，不再是月底。請把 period key 當作不透明字串。`complimentary` 授權仍按月計算。
4. **試用額度用完時的代碼**：試用授權用完時回應 402 `{"error":"trial_credit_used"}`（沒有其他欄位）。以往是 402 `cap_reached`（附 `capMicros`、`periodEndsAt`）。`complimentary` 授權用完時仍是 `cap_reached`。
5. **收費倍數**：`billedMicros` 由成本 × 1.5 改為成本 × 2。欄位不變，只是數值較大。倍數是設定值（`multiplierBps`），不是常數，營運上可以更改；用戶端不應自行以成本推算收費，一律以伺服器回傳的 `billedMicros`、`usedMicros` 及 `capMicros` 為準。
6. **自動試用的每日名額**：每個香港日最多建立 `autoTrialMaxPerDay` 筆自動試用（預設 100；2026-12-24 之前是 5）。名額用完後才第一次到來的新用戶不會得到試用，回應是原有的 402 `not_entitled`，`/me` 顯示 `state: "none"`；翌日（香港時間）再呼叫時，如有名額便會得到試用。2026-12-24 起，回應另有 `detail: "trial_daily_limit"`，用戶端可以據此顯示「今日名額已滿，明天再試」（見下文「拒絕的回應」）。
7. **SSE keep-alive 註解行**：成功的回應（HTTP 200 的串流）內，伺服器會在兩個事件之間送出以冒號開頭的註解行 `: keep-alive`。**用戶端必須忽略所有以冒號開頭的行。** 它不是事件，沒有 `data:`，亦沒有任何內容或用量數字。詳見下文「成功的回應：SSE 事件」。

### 網址及驗證

- AI 代理：`POST <AiProxyUrl>v1/converse`。`AiProxyUrl` 是 `Jarvis-<env>-AiProxy` stack 的輸出（Lambda Function URL，以 `/` 結尾，形如 `https://<id>.lambda-url.ap-southeast-1.on.aws/`）。sandbox、dev 及 prod 各有一個這個 stack（dev 及 prod 的要部署後才存在）。路徑必須是 `/v1/converse`、方法必須是 `POST`，否則回應 404 `{"error":"not_found"}`。
- 狀態：`GET <ApiBaseUrl>/me`。`ApiBaseUrl` 是 `Jarvis-<env>-Payment` stack 的輸出。
- 兩者都要 `Authorization: Bearer <Cognito access token>`。必須是該環境 user pool 的 app client 發出的 **access token**（不是 ID token）。
- 可選標頭 `x-jarvis-app-version`：只接受 `1.2.3` 或 `1.2.3-beta.1` 這類版本字串，其他內容會被忽略。

### 請求內容

JSON 物件，整個請求內容最多 524,288 位元組（UTF-8）。

| 欄位 | 必填 | 規則 |
| --- | --- | --- |
| `workload` | 是 | `"chat"`、`"mail_analysis"`、`"mail_sort"` 或 `"voice"` |
| `requestId` | 是 | UUID 字串。同一用戶 24 小時內重用同一個 id 會得到 409；每次嘗試（包括重試）都要用新的 id |
| `messages` | 是 | 1 至 200 則。每則是 `{"role": "user" 或 "assistant", "content": [區塊, ...]}`，`content` 不可為空 |
| `system` | 否 | 字串。不需要時**省略**這個欄位；`null` 會被拒絕 |
| `tools` | 否 | 只限 `chat` 及 `voice`。`{"tools": [{"toolSpec": {...}}, ...]}`，1 至 40 個，每個項目只可有 `toolSpec` 一個鍵。整個物件會原樣作為 Bedrock Converse 的 `toolConfig`。不需要時**省略**；`null` 會被拒絕 |
| `maxTokens` | 否 | 正整數。預設 2048，上限 8192（超過時以 8192 計）；無效的值當作預設 |

`content` 的每個區塊只可有一個鍵，而且必須是下列其中之一（格式與 Bedrock Converse 相同）：

- `{"text": "..."}`
- `{"toolUse": {"toolUseId": "...", "name": "...", "input": {...}}}`
- `{"toolResult": {"toolUseId": "...", "content": [...]}}`：`content` 不可為空，每個項目只可是 `{"text": "字串"}` 或 `{"json": {物件}}`

`messages` 內有 `toolUse` 或 `toolResult` 區塊時，同一個請求必須帶 `tools`。圖片、文件及其他區塊類型一律拒絕。

### 成功的回應：SSE 事件

HTTP 200，`content-type: text/event-stream`。每個事件是一行 `data: <JSON>`，後接一個空行；沒有 `event:` 或 `id:` 行。

**Keep-alive 註解行。** 串流開啟後，只要伺服器已有約 15 秒沒有寫入任何內容，便會寫入一行 `: keep-alive`，後接一個空行。這是 SSE 標準的註解行：

- **用戶端必須忽略所有以冒號（`:`）開頭的行**，不可把它當作事件，亦不可嘗試解析為 JSON。
- 它不帶任何內容、用量或收費數字，亦不計作事件；事件的次序及內容與沒有 keep-alive 時完全相同。
- 每次寫入事件後重新計時，所以回覆持續有文字送出時不會出現。它會在以下情況出現：備用模型連同工具使用（所有事件在回覆完成後才送出，期間只有 keep-alive）、模型長時間沒有輸出，以及回覆完成後記錄用量期間。
- `done` 或 `error` 之後不會再有 keep-alive。
- 串流開啟前（伺服器尚未回應 HTTP 狀態）沒有 keep-alive。
- 用戶端的讀取逾時應長於 15 秒，並留有餘裕；單次請求最長 300 秒。收到 keep-alive 只代表連線仍然開啟，不代表模型有進度。

| `type` | 欄位 | 說明 |
| --- | --- | --- |
| `delta` | `text` | 一段回覆文字 |
| `tool_use` | `toolUseId`、`name`、`input` | 一次完整的工具呼叫，在該工具區塊結束時送出。`input` 是已解析的 JSON（沒有參數時是 `{}`）。用戶端執行工具前必須自行檢查 `input` |
| `done` | `stopReason`、`modelId`、`inputTokens`、`outputTokens`、`billedMicros`、`period: {key, usedMicros, capMicros}` | 正常結束，是最後一個事件。`stopReason` 來自 Bedrock（例如 `end_turn`、`tool_use`、`max_tokens`）。`billedMicros` 是這次請求的收費；`period.usedMicros` 是計入這次請求後的累計用量 |
| `error` | `code` | 串流開始後失敗，是最後一個事件，取代 `done`。`code` 只會是 `upstream_error`。已產生的輸出仍會收費 |

串流以 `done` 或 `error` 其中一個結束。連線中斷時兩者都收不到，用戶端應當作失敗處理。模型的推理內容不會送出。備用模型（DeepSeek）連同工具使用時，所有事件會在回覆完成後一次過送出，等候期間只會收到 keep-alive 註解行。

用戶端須留意：

- **`done.modelId` 可以每次不同。** 主模型開啟串流時出現任何錯誤（不限於節流或無法使用），伺服器都會改用備用模型，所以同一個 `workload` 的兩次請求可以由不同模型回答。用戶端不應假設 `modelId` 固定，亦不應以它作判斷。
- **`done.period` 只反映月度額度（或試用）。** 由增值額度支付的部分不計入 `period.usedMicros`。沒有授權、只靠增值額度的用戶，`period.key` 是香港曆月（`mYYYY-MM`）、`usedMicros` 及 `capMicros` 都是 0。`billedMicros` 仍是這次請求的全部收費。增值餘額以 `GET /me` 的 `jarvisAi.balance` 為準。
- **`done.period.usedMicros` 只供參考。** 它是請求開始時讀到的用量加上這次的收費。同一用戶有多個請求同時進行時，這個數字不包括其他請求的收費，所以會偏低；多個請求同時通過上限檢查時，實際用量亦可以超過 `capMicros`。準確的用量以 `GET /me` 的 `jarvisAi.usedMicros` 為準。

### 拒絕的回應

串流開始前被拒絕時，回應是 `content-type: application/json` 的 `{"error": "<代碼>"}`。`cap_reached` 另有 `capMicros` 及 `periodEndsAt` 兩個欄位；`settle_balance` 及 `insufficient_credit` 的附加欄位見下表。檢查次序由上至下：

| HTTP | `error` | 何時出現 |
| --- | --- | --- |
| 404 | `not_found` | 路徑不是 `/v1/converse` 或方法不是 `POST` |
| 401 | `unauthenticated` | 沒有 token、token 無效或過期、不是 access token、不是這個 app client |
| 503 | `upstream_error` | 暫時取不到 Cognito 的簽署金鑰。可以重試，不應因此登出用戶 |
| 400 | `bad_request` | 請求內容不符合上文的規則 |
| 403 | `suspended` | 帳戶的 AI 使用權被停用，或該用戶有一宗增值付款的爭議（dispute）尚未了結 |
| 402 | `settle_balance` | 用戶有欠款（退款時已使用的額度無法從餘額扣回，或請求完成時其預留的額度已被退款收回）。附 `debtMicros`（整數微美元；極少數情況下沒有這個欄位）。下一次增值會先償還欠款，還清後才可使用 |
| 402 | `not_entitled` | 沒有有效授權：試用已過期或被撤銷、自動試用已關閉，或當日的自動試用名額已滿。伺服器知道原因時另附 `detail`（見表後說明） |
| 503 | `paused` | 新帳戶（從未有任何授權、本應得到自動試用）在全域暫停期間到來。2026-12-24 之前這個情況回應 402 `not_entitled` |
| 503 | `paused` | 全域暫停（包括設定列無效） |
| 402 | `trial_credit_used` | 試用授權的額度已用完 |
| 402 | `cap_reached` | `complimentary` 授權（或日後的訂閱）在本期的用量已達上限。附 `capMicros`、`periodEndsAt` |
| 402 | `insufficient_credit` | 月度額度（或試用）已用完或沒有授權，用戶有增值餘額，但未被其他進行中請求佔用的餘額不足以支付這次請求的最高可能收費。附 `balanceMicros`（可動用的增值餘額）及 `requiredMicros`（這次請求的最高可能收費） |
| 503 | `paused` | 所有用戶合計已達全域每日上限（香港時間每日重設），或無法讀取該合計 |
| 429 | `rate_limited` | 超過每分鐘上限、同時進行中的請求已有 8 個，或 Bedrock 節流 |
| 409 | `duplicate_request` | `requestId` 在 24 小時內用過 |
| 502 | `model_unavailable` | 主模型及備用模型都無法使用（包括預算 kill switch 已啟動） |
| 502 | `upstream_error` | 串流開始前的其他失敗，包括 Bedrock 不接受這個請求的內容。極少數情況下是 500 |

有增值餘額（未到期、未用完）的用戶，不會得到 `not_entitled`、`trial_credit_used` 或 `cap_reached`：這三種情況會改由增值額度支付，餘額不足時回應 `insufficient_credit`。沒有增值餘額的用戶，回應與以往完全相同。`suspended`、`settle_balance` 及 `insufficient_credit` 亦可以在 `duplicate_request` 的檢查之後出現（請求開始後，餘額被同時進行的另一個請求佔用，或剛好有退款、爭議到來）。

**`not_entitled` 的 `detail`（2026-12-24 新增，只會增加欄位）。** 回應是 `{"error":"not_entitled","detail":"<原因>"}`；伺服器不知道原因時沒有 `detail` 這個鍵（不會是 `null`），舊版用戶端可以忽略它。

| `detail` | 意思 |
| --- | --- |
| `trial_ended` | 帳戶曾有授權（試用或贈送，包括已過期及已撤銷的），現時沒有一筆有效 |
| `trial_daily_limit` | 帳戶從未有授權，而這次請求的自動試用因當日名額已滿被拒 |

Lambda 本身的並行上限（50）用盡時，Function URL 會直接回應 429，內容不是上述格式。

**伺服器自行結束過長的請求。** 請求在 Lambda 時限前 10 秒仍未完成時，伺服器會自行結束：模型尚未開始回應的，回應 502 `upstream_error`；串流已開始的，已送出的內容照常收費，然後送出 `{"type":"error","code":"upstream_error"}`。以往這類請求會被 Lambda 直接終止，沒有日誌、沒有用量記錄，而且佔用的進行中名額不會釋放。

**不要自動重試 502。** Bedrock 不接受請求內容時（例如訊息次序或工具定義不合 Bedrock Converse 的規則，而這些規則不在上文的檢查之內），主模型及備用模型都會拒絕，伺服器在兩個模型都試過之後才回應 502 `upstream_error`。同一內容再送一次，結果相同，而且每次都佔用每分鐘上限。502 應顯示為錯誤，由用戶決定是否再試；再試時須用新的 `requestId`。

### 限制

| 項目 | 數值 |
| --- | --- |
| 請求內容 | 524,288 位元組 |
| 訊息 | 200 則 |
| 工具 | 40 個（只限 `chat`、`voice`） |
| `maxTokens` | 預設 2048，上限 8192 |
| 每名用戶每分鐘 | `chat` 30、`voice` 30、`mail_analysis` 30、`mail_sort` 150（各自計算） |
| 每名用戶同時進行 | 8 個請求 |
| 單次請求時限 | 300 秒（Lambda timeout） |
| 全域每日上限 | 已收費 prod US$20、dev US$5、sandbox US$10（`globalDailyCapMicrosByEnv`，可在設定列以 `globalDailyCapMicros` 更改；見「JARVIS AI 營運」） |
| Bedrock 月度預算 | 每個環境各一個，預設 sandbox US$100、dev US$20、prod US$200（部署時以 `--context bedrockBudgetUsd=<美元>` 更改）；實際花費達 150% 時該環境的 kill switch 自動啟動。預算計算的是整個 AWS 帳戶的 Bedrock 花費，見「JARVIS AI 營運」 |

### `GET /me` 的 `jarvisAi`

`GET /me` 的回應在原有欄位之外有 `jarvisAi`。AI 資料讀取失敗時它是 `null`（其餘欄位照常），否則是：

| 欄位 | 類型 | 說明 |
| --- | --- | --- |
| `entitled` | boolean | 現時是否有使用權 |
| `source` | `"grant"`、`"subscription"`、`"topup"` 或 `null` | 使用權的來源。`"subscription"` 是 `active` 的 Pro 訂閱（2026-12-04 起開啟）。`"topup"` 只在沒有授權、只靠增值餘額時出現 |
| `state` | 字串 | `"grant_trial"`（試用授權，包括自動試用）、`"complimentary"`（按月的贈送授權）、`"pro"`（Pro 訂閱）、`"trial"`（`trialing` 的訂閱；Pro 已沒有試用，正常不會出現）、`"suspended"`、`"none"`。增值額度加入 `"topup"`（沒有授權但有增值餘額）及 `"debt"`（有欠款） |
| `periodKey` | 字串或 `null` | 計算期的識別碼，不透明。沒有使用權時是 `null` |
| `periodEndsAt` | ISO 時間或 `null` | 試用授權：試用到期時間。按月授權：本月結束時間（香港時間）。Pro：Stripe 本期結束時間 |
| `usedMicros` | 整數 | 本期已收費用量；沒有使用權時是 0 |
| `includedMicros` | 整數 | 本期額度 |
| `capMicros` | 整數 | 本期上限。`usedMicros >= capMicros` 時請求會被拒絕 |
| `hardStop` | boolean | 現時一律是 `true`：到達上限即停止 |
| `paused` | boolean | 設定列的全域暫停。不反映全域每日上限 |
| `accessRequestedAt` | ISO 時間或 `null` | 用戶上次以 `POST /me/ai-access-request` 申請使用權的時間 |

以上十一個欄位的名稱及意義與以往相同。增值額度在同一物件內另加七個欄位（`balance`、`allowance`、`lots`、`debt_usd_micros`、`debt_hkd`、`usage_by_feature`、`notices`），見下文「增值額度」。下面兩個例子只列出原有的欄位。

自動試用的例子（剛建立）：

```json
{
  "entitled": true, "source": "grant", "state": "grant_trial",
  "periodKey": "gauto-trial", "periodEndsAt": "2027-01-01T09:30:00.000Z",
  "usedMicros": 0, "includedMicros": 1000000, "capMicros": 1000000,
  "hardStop": true, "paused": false, "accessRequestedAt": null
}
```

試用用完後，`/me` 仍顯示 `entitled: true`、`state: "grant_trial"`，而 `usedMicros >= capMicros`；請求會得到 402 `trial_credit_used`。試用過期或被撤銷後，`/me` 顯示 `entitled: false`、`state: "none"`，請求會得到 402 `not_entitled`；用戶不會再獲得第二次試用。

**沒有使用權的原因（2026-12-24 新增，只會增加欄位）。** `state` 是 `"none"` 而且 `entitled` 是 `false` 時，`jarvisAi` 可以另有兩個鍵；其他狀態下這兩個鍵不存在（不會是 `null`）：

| 欄位 | 類型 | 說明 |
| --- | --- | --- |
| `detail` | `"trial_ended"` 或 `"trial_daily_limit"` | 意思與 `not_entitled` 的 `detail` 相同。伺服器不知道原因時（例如自動試用已關閉的新用戶）沒有這個鍵 |
| `trialEndedAt` | ISO 時間 | 只與 `trial_ended` 一同出現：最新一筆授權結束的時間（到期時間，或較早的撤銷時間）。授權列沒有可讀時間時沒有這個鍵 |

以往 `/me` 不能分辨「試用已過期」與「從未有使用權」，用戶端須自行記住曾經見過 `state: "grant_trial"`；現在可以直接用 `detail`。

**`GET /me` 的失敗回應（2026-12-24 起）。** 讀取用戶資料列失敗時回應 503 `{"error":"unavailable"}`，其他失敗回應 500 `{"error":"internal_error"}`。以往兩者都是未處理的例外（API Gateway 回應 500）。用戶端對任何非 2xx 的處理不變。

### 自動試用的規則（伺服器端）

- 條件：已登入、從未有任何授權（已撤銷及已過期的也算有）、沒有被停用、沒有全域暫停，而且自動試用沒有關閉。
- **所有環境的新帳戶都符合資格（2026-12-17 創辦人決定）。** prod 曾於 2026-12-13 至 12-17 只給網站 waitlist 上的帳戶；不在 waitlist 上的新用戶第一則訊息便被拒（402 `not_entitled`），所以取消。機制仍保留但沒有任何環境使用：stack 的 `waitlistTableName` 一旦設定，`/me` 及代理便會有環境變數 `WAITLIST_TABLE`，只有電郵在該表內的帳戶才得到試用；讀取失敗時不建立試用，日誌只記錄 `waitlist_check_failed` 及錯誤名稱，不記錄電郵。
- 授權列的 `grantId` 固定是 `auto-trial`，以「列不存在才寫入」的條件寫入，所以每名用戶一生只會成功一次；同時到達的請求只會建立一筆。列內記有 `createdBy: "auto-trial"`。
- 額度、有效期及每日名額在設定列（見下文「JARVIS AI 營運」）的 `autoTrialCreditMicros`（預設 0，即關閉；最多 20000000）、`autoTrialDays`（預設 30，最多 366）及 `autoTrialMaxPerDay`（預設 100，最多 1000；2026-12-24 之前預設 5）。`autoTrialCreditMicros` 或 `autoTrialMaxPerDay` 設為 0 即關閉自動試用。
- 預設值只在**設定列不存在**時使用。設定列一旦存在，必須三個欄位齊備才有自動試用；缺少任何一個，自動試用即視為關閉（其他服務照常）。任何一個欄位超出範圍時，整個設定列無效，等同全域暫停。
- 每日名額：每個香港日（00:00 起計）最多建立 `autoTrialMaxPerDay` 筆自動試用，所有用戶合計。伺服器在寫入試用之前，先對授權表內保留的計數列（`userId` 為 `#auto-trial-day`、`grantId` 為香港日期，內容是當日已計算的用戶 id）作一次條件式更新。已有任何授權列的用戶不會佔用名額；同一用戶同時到達的多個請求只佔一個名額。名額已滿時不寫入試用列，用戶得到 402 `not_entitled`（附 `detail: "trial_daily_limit"`），並寫入一行 `auto_trial_refused`，警報 `jarvis-<env>-ai-trial-refused` 會發電郵。計數列不會自動刪除，每日一列。
- 建立試用及因名額已滿而拒絕時，各記錄一行日誌（`auto_trial_created`、`auto_trial_refused`），內容只有用戶 id 的雜湊及香港日期，沒有電郵或任何內容。
- sandbox、dev 及 prod 的 `/me` 及代理都可以寫入自動試用，但只在該環境的設定列開啟自動試用時才會寫入；預設（沒有設定列）不會。
- 如在設定列開啟，任何能登入的人都會得到試用：user pool 開放自行註冊，伺服器沒有測試者名單。全域每日上限及月度預算是總額的限制。

### 創辦人授權指令

```bash
cd infra && (cd lambda/me && npm ci)     # 指令從這裡載入 AWS SDK
node scripts/grant.ts list   <電郵或用戶 id>
node scripts/grant.ts create <電郵或用戶 id> --type trial|complimentary_pro --usd <已收費美元> --days <日數>
node scripts/grant.ts revoke <電郵或用戶 id> <grantId>
# 選項：--env sandbox|dev|prod（預設 sandbox）、--profile <aws profile>（預設 jarvis-deploy）
```

指令先在該環境的 user pool 找出用戶，顯示該 Cognito 帳戶的狀態（`UserStatus`、是否啟用、是否外部供應商身份）及將要寫入的內容，輸入 `yes` 後才寫入；`--env prod` 須輸入 `prod`。輸入其他內容，或 stdin 已關閉（例如以管道執行），不會寫入，指令顯示「Nothing was written.」並以非零狀態結束。已停用的帳戶不能建立授權（仍可列出及撤銷）。`--usd` 是已收費金額（大於 0、最多 100）；`--days` 是 1 至 366。`trial` 是整個有效期內的一筆額度；`complimentary_pro` 是每個香港曆月的額度。用戶同時有多於一筆有效授權時，以最新建立的一筆為準。撤銷只標記 `revokedAt`，不會刪除該列。

### 創辦人專用測試：直接供應商模型（逐個用戶覆寫）

這是創辦人在英國以自己的測試帳戶進行的測試，**不是公開功能**。公司在香港註冊，而 Anthropic 及 OpenAI 都不支援香港，所以只有管理員逐個指定的用戶才會用到這兩個模型；沒有覆寫的用戶完全不受影響（同樣只用 Bedrock，收費倍數仍是 2）。桌面程式沒有任何改動，亦沒有模型選擇。

- **模型**（`config/jarvis-ai.json` 的 `catalog`，`provider` 為 `anthropic` 或 `openai`）：`claude-haiku-5-5`（Anthropic Messages API，`output_config.effort: "low"`，不送 thinking 預算、temperature 或 prefill）及 `gpt-6-luna`（OpenAI Chat Completions；有工具時 `reasoning_effort: "none"`，因為 2026-12-03 實測 `"low"` 連同工具會被拒絕；沒有工具時 `"low"`）。兩者的回應會轉換為與 Bedrock 完全相同的 SSE 事件（`delta`、`tool_use`、`done`、`error`）。思考內容不會送出，但所有輸出 token（包括思考）都會收費。
- **價格及倍數**：價格寫在目錄項目內（設定列不能更改，亦不能把任何 workload 的主模型或備用模型設為這兩個模型），2026-12-03 按官方價格頁核對。Haiku 5.5：每百萬 token 輸入 US$0.10、輸出 US$0.50；輸入超過 100,000 token 時整個請求改按 US$0.50 / US$2.50。gpt-6-luna：US$0.10 / US$0.50；輸入超過 272,000 token 時改按 US$0.20 / US$0.75（OpenAI 的快取輸入價 US$0.01 未有分開計算，一律按完整輸入價收費，只會多收、不會少收）。收費倍數是目錄項目的 `multiplierBps: 15000`（1.5 倍），其他模型仍用設定列的 `multiplierBps`。
- **覆寫列**：`jarvis-<env>-ai-config` 表內 `config` 為 `model-overrides` 的一列，`users` 以 Cognito user id 為鍵，值是 `{model, setAt, setBy}`；不存電郵。代理每 30 秒最多讀一次；讀取失敗時當作沒有覆寫。
- **次序及備用**：有覆寫的用戶，所有 workload（`chat`、`mail_analysis`、`mail_sort`、`voice`）先試覆寫的模型；在輸出任何內容之前失敗（金鑰缺失、供應商拒絕、節流等）便改用該 workload 原本的 Bedrock 主模型，再失敗才用備用模型。增值額度的預留按三者之中最貴的一個計算。
- **金鑰**：Secrets Manager 的 `jarvis/<env>/anthropic-api-key` 及 `jarvis/<env>/openai-api-key`，由創辦人建立（stack 不會建立，亦不經 CloudFormation）。代理只可讀取所屬環境的這兩個 secret，每次冷啟動讀一次，只存於記憶體。secret 不存在時，這兩個模型不可用，請求一律用 Bedrock，不會出錯。**prod 的 secret 未建立。**
- **限制**：Bedrock 月度預算及 kill switch 不涵蓋這兩個供應商的花費；全域每日上限（已收費）仍然適用。

```bash
cd infra && (cd lambda/me && npm ci)     # 指令從這裡載入 AWS SDK
node scripts/model-override.ts set   <電郵或用戶 id> --model claude-haiku-5-5|gpt-6-luna --env dev
node scripts/model-override.ts clear <電郵或用戶 id> --env dev
node scripts/model-override.ts list  --env dev
# --env 必須提供（sandbox|dev|prod），沒有預設值；--profile <aws profile>（預設 jarvis-deploy）
```

寫入前會顯示 Cognito 帳戶狀態、現有覆寫及將要寫入的整列，輸入 `yes` 後才寫入；`--env prod` 須輸入 `prod`。已停用的帳戶不能設定覆寫。寫入以讀取時的 `version` 作條件，期間有其他人寫入時會失敗，重新執行即可。

## 增值額度（預付 HK$ 額度）

用戶可以一次性付款購買 JARVIS AI 額度。本節是桌面程式所依據的合約，內容與 `lambda/ai-proxy/credits.ts`（金額規則）、`credit-store.ts`（帳本）、`lambda/stripe-checkout/topup.ts`、`lambda/stripe-webhook/topup-events.ts`、`lambda/me/` 的程式碼一致。**桌面程式尚未使用這些端點**（付費牆及「購買額度」按鈕在另一個 PR）。

### 規則

- **面額**：HK$50、HK$100、HK$200（設定列的 `topUpPacksHkd`）。
- **匯率**：每 1 美元兌 7.8 港元（設定列的 `hkdPerUsdE4`，78000 即 7.8000）。每筆額度在入帳時固定其匯率，其後更改設定不影響已購買的額度：未動用的 HK$50 永遠顯示 HK$50.00。額度以整數微美元記帳（HK$50 = 6,410,256 微美元），港元金額以整數仙記帳，全部計算不使用浮點數。
- **有效期**：由付款時間起計 12 個月（`creditExpiryMonths`）。到期的一刻起，該筆額度不能再使用，讀取時亦不再計入餘額；每日的排程其後把餘額歸零並留下帳本紀錄及通知。
- **使用次序**：先用月度額度（或試用），用完才用增值額度；增值額度之間先用最早到期的一筆。
- **預留再結算**：月度額度不足以支付一次請求的最高可能收費時，伺服器先在增值額度預留差額，回覆完成後按實際收費扣除，餘下的即時釋放。月度額度已用完（或沒有授權）時，增值餘額必須足以支付整次請求的最高可能收費，否則回應 402 `insufficient_credit`。預留不會多於可動用的餘額，八個同時進行的請求亦不會令餘額變成負數。
- **未能結算的預留**：請求在模型開始後中斷而無法結算時，預留會保留，由每 15 分鐘執行一次的排程處理：預留滿 15 分鐘後，按請求的輸入大小估算收費（不計輸出），用量紀錄標示為估算（`estimated: true`），並通知創辦人。例外：請求已經完成、實際用量已知，只是結算兩次都寫不進帳本時，伺服器會把實際用量（模型、區域、token 數目、成本、收費、狀態及延遲，不含任何內容）記在該預留上（`knownCost`）；排程其後按這個**實際金額**結算，寫入的用量紀錄與正常結算完全相同，不標示為估算，亦不產生標記（代理的 `meterFailed` 警報已經通知）。只有連實際用量也記不下時，才按上述估算收費。
- **退款**：以 Stripe 退款成功（`succeeded`）為準，按退款佔該次付款的比例收回額度。該筆額度的餘額不足（已使用）時，不足之數從其他額度扣除；仍不足時記為欠款。有欠款的用戶不能使用 JARVIS AI（402 `settle_balance`），下一次增值會先償還欠款。同一筆退款重複送達只處理一次；同一次付款可以分多次部分退款。
- **退款與進行中的請求**：退款（或敗訴的爭議）收回額度時，不理會該額度是否正被進行中的請求預留，所以退款當下的通知、帳目及欠款數字都是準確的，用戶亦不會因為有請求仍在進行而被擋住。該請求完成結算時，如果它預留的額度已被收回，欠缺的部分先從其他**沒有被預留**的額度按使用次序扣除；仍不足時才記為欠款，並另有一行帳目（`debt`，`reference` 是請求 id）、一則通知（`kind: "debt"`）及一個創辦人標記（`debt_recorded`）。請求沒有產生收費的話，不會有欠款。退款與結算無論誰先誰後，用戶最終的餘額減欠款都相同。「沒有被預留」是以該請求結算當刻計算：被收回額度的預留不會預先佔用其他額度，所以其間另一個請求可以預留其他額度的全部餘額；先前的請求結算時如果找不到未被預留的額度，其收費會暫時記為欠款，待另一個請求結算並釋放未用的預留時立即償還（測試：`credits.test.ts`「credit a refund removed from under a hold…」）。額度在請求進行期間到期而又被退款時（不論先後），用戶不會因未使用的額度而欠款或失去其他額度：退款先從該筆額度本身扣除，請求只就實際使用而該筆額度已不足的部分動用其他額度或記為欠款（測試：「a lot expires and is refunded while a request holds it…」）。
- **退款失敗**：Stripe 回報退款失敗或被取消（`failed`、`canceled`）時，伺服器會記下這筆退款已失敗。尚未收回額度的，其後即使收到同一筆退款「已成功」的事件（Stripe 不保證事件次序，重送的事件可能遲到），亦不會收回額度，並通知創辦人（`refund_not_applied`）。額度已被收回的，額度不會自動補回：用戶收到 `refund_failed` 通知，創辦人收到 `refund_reversed` 標記，而該筆退款的金額會記在該筆額度上（「已收回額度但未退款」，`unrefundedCents`）。其後同一筆額度再有退款成功（即創辦人在 Stripe 重新發出退款，退款 id 不同）或爭議敗訴時，先抵銷這個金額，只就超出的部分再收回額度，所以重新發出的退款不會令用戶被扣兩次。
- **爭議（dispute）**：爭議開啟期間，該用戶的 JARVIS AI 停用（403 `suspended`），亦不能再增值。爭議勝訴後恢復；敗訴則當作該金額的退款處理。
- **金額來源**：入帳金額只取自 Stripe 回報的實付資料（貨幣必須是 `hkd`、`amount_total` 及項目的 Price 必須與一個已設定的面額完全相符），不採用用戶端或 metadata 的任何數值。不相符的付款不會建立額度，只會記錄並通知創辦人處理。

### `GET /me` 的 `jarvisAi` 新增欄位

新欄位使用 snake_case。港元金額是兩位小數的字串（例如 `"63.20"`），美元金額是整數微美元。

| 欄位 | 類型 | 說明 |
| --- | --- | --- |
| `balance` | `{usd_micros, hkd}` | 未到期的增值餘額合計（不包括月度額度）。`hkd` 按每筆額度各自的匯率換算後相加。進行中請求所預留的部分仍計算在內 |
| `allowance` | `{included_usd_micros, used_usd_micros, resets_at, hkd_rate, included_hkd, used_hkd, remaining_hkd}` | 月度額度（或試用）：額度、已用、期末時間（沒有授權時是 `null`），以及顯示用的匯率（例如 `"7.8000"`）。匯率在該期第一次使用時固定；該期未有用量時是現行匯率。三個港元欄位按這個匯率計算：`included_hkd` 及 `used_hkd` 各自由微美元換算並四捨五入至仙；`remaining_hkd` 是 `included_hkd` 減 `used_hkd`（不會少於 `"0.00"`），所以三個數字必定相符 |
| `lots` | 陣列 | 每筆增值額度：`id`、`hkd_paid`、`remaining_usd_micros`、`remaining_hkd`、`purchased_at`、`expires_at`、`status`（`"active"`、`"depleted"`、`"expired"`、`"refunded"`）。可使用的排在最前（按使用次序），其餘按購買時間由新至舊；最多 50 筆 |
| `debt_usd_micros` | 整數 | 欠款；沒有時是 0 |
| `debt_hkd` | 字串 | 欠款的港元金額；沒有時是 `"0.00"`。計算方法見下文「港元金額的計算」 |
| `usage_by_feature` | 物件 | 本期每項功能（`chat`、`mail_analysis`、`mail_sort`、`voice`）的 `requests`、`billed_usd_micros` 及 `billed_hkd`，月度額度與增值額度支付的合計。沒有授權時，「本期」是香港曆月 |
| `notices` | 陣列 | 最近 10 則通知，由新至舊：`kind`（`"refund"`、`"refund_failed"`、`"debt"`、`"expiry"`、`"dispute_opened"`、`"dispute_won"`、`"dispute_lost"`）、`at`、`lot_id`、`hkd`（退款、到期或爭議的金額；`"debt"` 則是欠款金額）、`taken_hkd`（退款時，該次購買已使用而要從其他餘額扣回的金額）、`debt_usd_micros`、`debt_hkd`（未能扣回而記為欠款的金額） |

#### 港元金額的計算

桌面程式只顯示伺服器提供的港元金額，不自行換算。所有港元金額都以整數運算得出，不使用浮點數；每個金額只在最後進位一次。

| 金額 | 採用的匯率 | 進位 |
| --- | --- | --- |
| `lots[].remaining_hkd`、`balance.hkd` | 每筆額度入帳時固定的匯率；`balance.hkd` 是各筆額度的金額相加 | 每筆額度四捨五入至仙 |
| `allowance.included_hkd`、`allowance.used_hkd` | 該期固定的匯率（`allowance.hkd_rate`） | 四捨五入至仙 |
| `allowance.remaining_hkd` | 不另行換算：`included_hkd` 減 `used_hkd`，不少於 0 | 不適用 |
| `usage_by_feature.<功能>.billed_hkd`、`GET /usage` 每筆紀錄的 `billed_hkd` | 一次收費按付款來源分開計值：由月度額度支付（及由 JARVIS 承擔）的部分按該期固定的匯率；由每筆增值額度支付的部分按該筆額度自己的匯率；記為欠款的部分按欠款所屬額度的匯率 | 各部分先以整數準確相加，最後才四捨五入至仙一次 |
| `debt_hkd` | 現行設定的匯率（`hkdPerUsdE4`） | 無條件進位至仙 |
| `notices[]` 及 `GET /billing/history` 的金額 | 相關額度入帳時固定的匯率（寫入時已計算並儲存，其後不變） | 四捨五入至仙 |

- **`debt_hkd` 的來由**：欠款以微美元記帳，不屬於任何一筆額度，所以沒有自己的匯率。欠款由下一次增值償還，而新增值的額度按當時設定的匯率換算，因此 `debt_hkd` 採用現行設定的匯率，並無條件進位：它是「按現行匯率，最少要增值多少港元才足以還清欠款」。只要有欠款，這個數字不會是 `"0.00"`。設定的匯率更改後，這個數字會隨之改變；`debt_usd_micros` 不變。通知內的 `debt_hkd` 是記下欠款當時按該筆額度匯率計算的金額，兩者可以相差一仙；帳戶的欠款總額一律以頂層的 `debt_hkd` 為準。
- **一次收費由多個來源支付時**（例如月度額度加兩筆不同匯率的增值額度），`billed_hkd` 是各部分的準確金額相加後才進位，不是各部分分別進位後相加，所以不會因為拆分而多出或少了一仙。
- **不要把多筆 `billed_hkd` 相加**：每筆請求的金額一般少於一仙，各自進位後相加會與 `usage_by_feature` 的合計不同。要顯示合計，請使用 `usage_by_feature.<功能>.billed_hkd`。同理，`usage_by_feature` 四項功能的 `billed_hkd` 相加，與 `allowance.used_hkd` 亦可能相差數仙。

退款通知的三個金額對應這句話：「已退款 HK$`hkd`；該次購買已使用的額度中，HK$`taken_hkd` 已從你的餘額扣回」，有欠款時再加「尚欠 HK$`debt_hkd`」。通知文字由用戶端按語言顯示，伺服器只提供金額。

`"refund_failed"` 表示一筆退款在額度已被收回之後，Stripe 回報該退款失敗或被取消：款項沒有退回用戶，而額度亦沒有自動補回，須由創辦人處理。`hkd` 是該筆退款的金額，其餘金額欄位是 0。每筆退款最多出現一次。用戶端應顯示「這筆退款未能完成，我們會跟進」一類的訊息。

`"debt"` 表示一個請求完成時，它預留的額度已被退款（或敗訴的爭議）收回，而其他額度亦不足以支付，該請求的收費因而記為欠款。`hkd` 與 `debt_hkd` 都是這次記下的欠款（按被收回的那筆額度的匯率換算），`debt_usd_micros` 是同一金額的微美元，`taken_hkd` 是 0，`lot_id` 是被收回的那筆額度。每個請求最多出現一次。這與退款通知內的欠款是兩回事：退款通知的欠款在退款當下記下，`"debt"` 通知的欠款在請求結算時記下；帳戶的欠款總額一律以 `debt_usd_micros`（`jarvisAi` 頂層）為準。用戶端應顯示「有一次使用在退款後才完成，費用 HK$`hkd` 已記為欠款，下次增值時會先扣除」一類的訊息。

**用戶端必須處理的值**（遇到不認識的值時應顯示通用訊息，不可當作錯誤）：`notices[].kind` 現有七種（上表）；`state` 的 `"topup"`、`"debt"`；`source` 的 `"topup"`；`GET /usage` 的 `funding_source` 四種及 `debt_usd_micros`；`GET /billing/history` 的 `type` 九種；`/v1/converse` 的 402 `settle_balance`、402 `insufficient_credit`。

原有欄位在以下三種情況有新的值，其他情況與以往完全相同：

| 情況 | `entitled` | `source` | `state` | 其他 |
| --- | --- | --- | --- | --- |
| 沒有授權，但有增值餘額 | `true` | `"topup"` | `"topup"` | `periodKey` 是香港曆月（`mYYYY-MM`），`periodEndsAt` 是月底；`usedMicros`、`includedMicros`、`capMicros` 都是 0 |
| 有欠款 | `false` | 不變 | `"debt"` | 其餘欄位不變。請求會得到 402 `settle_balance` |
| 有未了結的爭議 | `false` | 不變 | `"suspended"` | 其餘欄位不變。請求會得到 403 `suspended` |

**有授權而月度額度已用完的用戶**（`usedMicros >= capMicros`），只要 `balance.usd_micros` 大於 0，請求仍會獲接納並由增值額度支付。用戶端判斷可否使用時，須同時查看 `balance`，不能只看 `usedMicros` 與 `capMicros`。

讀取增值資料失敗時，`jarvisAi` 整個是 `null`（與讀取其他 AI 資料失敗時相同），不會只回傳部分欄位。

### `POST /topup`

`POST <ApiBaseUrl>/topup`，需 Cognito access token。請求內容 `{"pack": 50, "locale": "zh-HK"}`：`pack` 是面額（整數港元），`locale` 可省略（`en` 或 `zh-HK`，預設 `en`）。成功時回應 200 `{"checkoutUrl": "https://checkout.stripe.com/..."}`，用戶端在瀏覽器開啟。付款完成後 Stripe 轉到 `https://jarvis-automation.com/<locale>/payment/success?session_id=...`，取消則到 `/payment/cancel`，與訂閱付款相同。

這個端點不會入帳。額度由 webhook 在 Stripe 確認付款後建立，一般在數秒內；用戶端在付款頁關閉後應重新讀取 `GET /me`，並容許短暫延遲。延遲到帳的付款方式會在款項確認後才入帳。

| HTTP | `error` | 何時出現 |
| --- | --- | --- |
| 401 | `missing_identity` | token 內沒有用戶身份 |
| 400 | `invalid_pack` | `pack` 不是現有的面額 |
| 503 | `topup_prices_not_configured` | 這個環境未設定面額的 Stripe Price id |
| 503 | `topup_unavailable` | 設定列無效 |
| 503 | `paused` | 全域暫停期間不售賣額度 |
| 403 | `suspended` | 帳戶的 AI 使用權被停用，或有未了結的爭議 |
| 409 | `billing_busy` | 同一帳戶另一個付款操作正在進行，稍後重試 |

有欠款的用戶可以增值（增值正是償還欠款的方法）。API Gateway 對這條路由的限流是每秒 2 次、burst 5。

### `GET /usage`

`GET <ApiBaseUrl>/usage?cursor=&limit=`，需 Cognito access token。回傳登入用戶自己的請求紀錄，由新至舊。`limit` 是 1 至 100，預設 50；`cursor` 是上一頁回應的 `next_cursor`。

```json
{
  "items": [{
    "request_id": "…", "time": "2026-12-02T04:00:00.000Z", "feature": "chat", "model": "qwen.qwen3-32b-v1:0",
    "input_tokens": 1000, "output_tokens": 500, "billed_usd_micros": 1090, "billed_hkd": "0.01", "status": "ok",
    "funding_source": "mixed", "allowance_usd_micros": 300, "topup_usd_micros": 790, "debt_usd_micros": 0, "estimated": false
  }],
  "next_cursor": null
}
```

`billed_hkd` 是 `billed_usd_micros` 的港元金額（兩位小數的字串），計算方法見上文「港元金額的計算」；所屬期間沒有記錄匯率的舊紀錄，按現行設定的匯率計算。`funding_source` 是 `"allowance"`、`"topup"`、`"mixed"` 或 `"none"`（沒有任何額度支付的收費，極少出現）。`debt_usd_micros` 一般是 0；大於 0 時，該請求預留的額度在它完成前已被退款收回，這部分收費記為用戶的欠款（見上文 `"debt"` 通知），並當作由增值額度支付來決定 `funding_source`。`allowance_usd_micros`、`topup_usd_micros`、`debt_usd_micros` 加上 JARVIS 自行承擔的部分，等於 `billed_usd_micros`。`status` 是 `"ok"` 或 `"error"`。`estimated` 是 `true` 時，該請求未能正常結算，收費是估算。紀錄只有時間、功能、模型、token 數目及金額，沒有任何提示、訊息或回覆內容；用量紀錄保留約 400 日。`next_cursor` 是 `null` 即沒有下一頁。錯誤：400 `invalid_limit`、400 `invalid_cursor`、401 `missing_identity`、500 `history_unavailable`。

### `GET /billing/history`

`GET <ApiBaseUrl>/billing/history?cursor=`，需 Cognito access token。回傳登入用戶自己的額度帳目，由新至舊，每頁 50 筆。

```json
{
  "items": [
    { "type": "refund", "at": "2026-12-02T04:00:00.000Z", "lot_id": "cs_…", "hkd": "20.00", "usd_micros": 2564102, "reference": "re_…" },
    { "type": "purchase", "at": "2026-12-01T04:00:00.000Z", "lot_id": "cs_…", "hkd": "50.00", "usd_micros": 6410256, "reference": "cs_…" }
  ],
  "next_cursor": null
}
```

`type` 是 `"purchase"`（購買）、`"debt_settlement"`（新購買的額度，或請求完成後釋放的預留，用於償還欠款）、`"refund"`（退款收回的額度）、`"refund_shortfall"`（退款時從其他額度扣回的部分）、`"debt"`（未能扣回而記下的欠款：退款時記下的，`reference` 是退款或爭議的 id；請求結算時記下的，`reference` 是請求 id）、`"expiry"`（到期）、`"dispute_opened"`、`"dispute_won"`、`"dispute_lost"`。金額一律是正數，增減由 `type` 決定；`hkd` 在沒有港元金額時是 `null`。`reference` 是相關的 Stripe Checkout session、退款或爭議的 id，或請求 id。帳目不會自動刪除。錯誤：400 `invalid_cursor`、401 `missing_identity`、500 `history_unavailable`。

### 合約清單（由測試核對）

以下六個清單是完整的：每一項都與程式碼逐一核對，程式碼多了或少了一項，測試（`credits.test.ts`、`lambda/me/index.test.ts`、`lambda/me/history.test.ts` 內「the README lists…」的測試，讀取本檔案內 `<!-- contract:… -->` 標記之間的表格第一欄）便會失敗。欄位路徑的寫法：`a.b` 是物件 `a` 的欄位 `b`，`a[].b` 是陣列 `a` 每個項目的欄位 `b`。各欄位的詳細說明見上文各節；金額欄位的計算方法見「港元金額的計算」。

#### 通知種類（`jarvisAi.notices[].kind`）

<!-- contract:notice-kinds -->
| `kind` | 何時出現 | `hkd` 的意思 |
| --- | --- | --- |
| `refund` | 一筆退款成功，額度已收回 | 退款金額 |
| `refund_failed` | 額度已收回的退款其後失敗或被取消；額度沒有自動補回 | 該筆退款的金額 |
| `debt` | 請求完成時，它預留的額度已被退款收回，收費記為欠款 | 這次記下的欠款 |
| `expiry` | 一筆額度到期，餘額歸零 | 到期時餘下的金額 |
| `dispute_opened` | 銀行就一筆付款提出爭議，JARVIS AI 暫停 | 爭議金額 |
| `dispute_won` | 爭議勝訴，額度不變 | 爭議金額 |
| `dispute_lost` | 爭議敗訴，額度按爭議金額收回 | 爭議金額 |
<!-- /contract:notice-kinds -->

#### 帳目種類（`GET /billing/history` 的 `items[].type`）

<!-- contract:history-types -->
| `type` | 意思 | 額度增減 | `reference` |
| --- | --- | --- | --- |
| `purchase` | 購買 | 增加 | Checkout session id |
| `debt_settlement` | 以新購買的額度，或請求完成後釋放的預留，償還欠款 | 減少（欠款同時減少） | 新購買的 Checkout session id，或釋放預留的請求 id |
| `refund` | 退款收回的額度。重新發出的退款如果已由先前失敗的退款抵銷，金額是 0 | 減少 | 退款 id |
| `refund_shortfall` | 退款時，該次購買已使用的部分從其他額度扣回 | 減少 | 退款或爭議 id |
| `debt` | 未能扣回而記下的欠款（退款時，或請求結算時） | 不變（欠款增加） | 退款或爭議 id，或請求 id |
| `expiry` | 額度到期 | 減少 | 額度 id |
| `dispute_opened` | 爭議提出 | 不變 | 爭議 id |
| `dispute_won` | 爭議勝訴 | 不變 | 爭議 id |
| `dispute_lost` | 爭議敗訴，按爭議金額收回額度 | 減少 | 爭議 id |
<!-- /contract:history-types -->

#### 標記種類（只供創辦人，寫入帳本的 `#flag` 分割區，用戶端看不到）

<!-- contract:flag-kinds -->
| `kind` | 意思 |
| --- | --- |
| `payment_mismatch` | 付款與任何面額不符，沒有入帳 |
| `currency_mismatch` | 退款或爭議的貨幣不是港元，沒有處理 |
| `dispute_opened` | 爭議提出，該用戶的 JARVIS AI 已暫停 |
| `dispute_lost` | 爭議敗訴，額度已收回 |
| `dispute_status_unknown` | 爭議以未知的狀態結束，用戶維持暫停 |
| `debt_recorded` | 記下了一筆欠款（退款時或請求結算時） |
| `refund_exceeds_purchase` | 退款合計超過購買金額，超出部分沒有計算 |
| `refund_reversed` | 已收回額度的退款其後失敗或被取消 |
| `refund_not_applied` | 退款先被回報失敗，其後的「已成功」事件沒有收回額度 |
| `stale_reservation` | 逾時的預留按估算收費 |
| `hold_already_recorded` | 逾時的預留已有用量紀錄，已釋放而沒有再收費 |
| `unfunded_spend` | 實際收費超出預留，超出部分由 JARVIS 承擔 |
| `change_too_large` | 變更超出單一交易上限，沒有寫入 |
<!-- /contract:flag-kinds -->

#### `GET /me` 的 `jarvisAi` 全部欄位

<!-- contract:me -->
| 欄位 | 類型 | 說明 |
| --- | --- | --- |
| `entitled` | boolean | 現時是否有使用權 |
| `source` | 字串或 `null` | `"grant"`、`"subscription"`、`"topup"` |
| `state` | 字串 | `"grant_trial"`、`"complimentary"`、`"suspended"`、`"none"`、`"topup"`、`"debt"`（訂閱開啟後另有 `"trial"`、`"pro"`） |
| `periodKey` | 字串或 `null` | 計算期的識別碼 |
| `periodEndsAt` | ISO 時間或 `null` | 計算期結束時間 |
| `usedMicros` | 整數 | 本期月度額度已收費用量（微美元） |
| `includedMicros` | 整數 | 本期月度額度（微美元） |
| `capMicros` | 整數 | 本期上限（微美元） |
| `hardStop` | boolean | 現時一律是 `true` |
| `paused` | boolean | 全域暫停 |
| `accessRequestedAt` | ISO 時間或 `null` | 上次申請使用權的時間 |
| `balance.usd_micros` | 整數 | 未到期的增值餘額（微美元） |
| `balance.hkd` | 港元字串 | 同上，各筆額度按自己的匯率換算後相加 |
| `allowance.included_usd_micros` | 整數 | 月度額度（微美元） |
| `allowance.used_usd_micros` | 整數 | 月度額度已用（微美元） |
| `allowance.resets_at` | ISO 時間或 `null` | 期末時間；沒有授權時是 `null` |
| `allowance.hkd_rate` | 字串 | 該期的匯率，四位小數，例如 `"7.8000"` |
| `allowance.included_hkd` | 港元字串 | 月度額度，按該期匯率 |
| `allowance.used_hkd` | 港元字串 | 月度額度已用，按該期匯率 |
| `allowance.remaining_hkd` | 港元字串 | `included_hkd` 減 `used_hkd`，不少於 `"0.00"` |
| `lots[].id` | 字串 | 額度 id（Checkout session id） |
| `lots[].hkd_paid` | 港元字串 | 購買金額 |
| `lots[].remaining_usd_micros` | 整數 | 餘額（微美元）；到期後是 0 |
| `lots[].remaining_hkd` | 港元字串 | 餘額，按該筆額度的匯率 |
| `lots[].purchased_at` | ISO 時間 | 購買時間 |
| `lots[].expires_at` | ISO 時間 | 到期時間 |
| `lots[].status` | 字串 | `"active"`、`"depleted"`、`"expired"`、`"refunded"` |
| `debt_usd_micros` | 整數 | 欠款（微美元）；沒有時是 0 |
| `debt_hkd` | 港元字串 | 欠款，按現行設定匯率無條件進位；沒有時是 `"0.00"` |
| `usage_by_feature.<feature>.requests` | 整數 | 本期該功能的請求數目。`<feature>` 是 `chat`、`mail_analysis`、`mail_sort`、`voice` |
| `usage_by_feature.<feature>.billed_usd_micros` | 整數 | 本期該功能的收費（微美元） |
| `usage_by_feature.<feature>.billed_hkd` | 港元字串 | 同上的港元金額 |
| `notices[].kind` | 字串 | 見「通知種類」 |
| `notices[].at` | ISO 時間 | 通知時間 |
| `notices[].lot_id` | 字串或 `null` | 相關額度 |
| `notices[].hkd` | 港元字串 | 見「通知種類」 |
| `notices[].taken_hkd` | 港元字串 | 退款時從其他餘額扣回的金額；其他種類是 `"0.00"` |
| `notices[].debt_usd_micros` | 整數 | 這則通知記下的欠款（微美元） |
| `notices[].debt_hkd` | 港元字串 | 同上的港元金額，按相關額度的匯率 |
<!-- /contract:me -->

#### `GET /usage` 全部欄位

<!-- contract:usage -->
| 欄位 | 類型 | 說明 |
| --- | --- | --- |
| `items[].request_id` | 字串 | 請求 id |
| `items[].time` | ISO 時間 | 請求時間 |
| `items[].feature` | 字串 | `chat`、`mail_analysis`、`mail_sort`、`voice` |
| `items[].model` | 字串 | 模型 id |
| `items[].input_tokens` | 整數 | 輸入 token 數目 |
| `items[].output_tokens` | 整數 | 輸出 token 數目 |
| `items[].billed_usd_micros` | 整數 | 收費（微美元） |
| `items[].billed_hkd` | 港元字串 | 收費的港元金額 |
| `items[].status` | 字串 | `"ok"` 或 `"error"` |
| `items[].funding_source` | 字串 | `"allowance"`、`"topup"`、`"mixed"`、`"none"` |
| `items[].allowance_usd_micros` | 整數 | 由月度額度支付的部分 |
| `items[].topup_usd_micros` | 整數 | 由增值額度支付的部分 |
| `items[].debt_usd_micros` | 整數 | 記為欠款的部分；一般是 0 |
| `items[].estimated` | boolean | `true` 表示收費是估算 |
| `next_cursor` | 字串或 `null` | 下一頁的游標；`null` 即沒有下一頁 |
<!-- /contract:usage -->

#### `GET /billing/history` 全部欄位

<!-- contract:history -->
| 欄位 | 類型 | 說明 |
| --- | --- | --- |
| `items[].type` | 字串 | 見「帳目種類」 |
| `items[].at` | ISO 時間 | 帳目時間 |
| `items[].lot_id` | 字串或 `null` | 相關額度 |
| `items[].hkd` | 港元字串或 `null` | 金額，一律是正數；沒有港元金額時是 `null` |
| `items[].usd_micros` | 整數 | 金額（微美元），一律是正數或 0 |
| `items[].reference` | 字串 | 引起這行帳目的 Checkout session、退款、爭議或請求的 id |
| `next_cursor` | 字串或 `null` | 下一頁的游標；`null` 即沒有下一頁 |
<!-- /contract:history -->

### 設定

設定列（見下文「JARVIS AI 營運」）的三個欄位：`hkdPerUsdE4`（70000 至 90000）、`topUpPacksHkd`（1 至 10 個互不相同的正整數，每個不多於 10000）、`creditExpiryMonths`（1 至 60）。預設值在 `config/jarvis-ai.json`，並有測試確保與 `registry/registry.json` 的 `managed.hkd_per_usd`、`managed.top_up_packs_hkd`、`managed.credit_expiry_months` 相同。設定列存在但缺少這三個欄位時使用預設值；任何一個超出範圍時整個設定列無效，等同全域暫停。更改匯率只影響其後入帳的額度。更改面額時，須同時部署對應的 `stripeTopUpPriceIds`。

Pro 訂閱（HK$148／月，按月以港元收費，沒有免費試用）每個 Stripe 收費期包含 `includedMicros` 的 JARVIS AI 用量，預設 6410256 微美元，即 HK$50 按 7.8 的匯率換算並向下取整（與 HK$50 面額入帳的微美元相同），`allowance.included_hkd` 顯示 `"50.00"`；測試確保它與 `registry/registry.json` 的 `managed.allowances_usd_micros.pro` 相同（2026-12-04 創辦人決定，由 HK$100 改為 HK$50）。額度按 Stripe 收費期計算：webhook 把 `current_period_start` 寫入用戶列的 `periodStartsAt`，代理以它作計算期（`s<periodStartsAt>`），所以每期重新開始，未用的額度不會累積。2026-12-04 之前寫入的訂閱列沒有 `periodStartsAt`，在下一個 Stripe 事件（最遲是下次續期）到達前按香港曆月計算；當時 prod 沒有 Pro 訂閱者，所以沒有寫回填程式。續期時 Stripe 先把收費期推前、`latest_invoice` 指向新的草稿發票，約一小時後才收款：webhook 只要求**第一張**發票（`billing_reason` 為 `subscription_create` 或不明）已付款，續期、改方案的未付發票不會令 Pro 變回 Free；收款失敗時訂閱轉為 `past_due`。這個額度只在設定列的 `subscriptionAccess` 為 `true` 時適用；**`config/jarvis-ai.json` 的預設自 2026-12-04 起是 `true`**，而 sandbox、dev 及 prod 都沒有 `current` 設定列，所以部署 AiProxy 及 Payment 後即生效。設定列存在而沒有這個欄位時仍視為 `false`。**`includedMicros` 是硬性上限**：先用本期額度，用完後請求只可由增值額度支付（按到期日最早的增值額度），沒有增值額度時回 402 `cap_reached`，增值餘額不足以支付該請求的最高可能收費時回 402 `insufficient_credit`。伺服器不會向 Stripe 按用量收費（`meterToStripe` 一律 `false`），所以不存在超額收費。`/me` 的 `includedMicros` 及 `capMicros` 就是代理執行的數字（用戶列的 `aiCapMicros` 仍可個別改變上限）。`defaultCapMicros` 已不再使用，只為令舊的設定列仍然有效而保留。Team 訂閱、`past_due`（Stripe 重試扣款期間）及已取消的訂閱沒有 JARVIS AI 額度；`past_due` 的 `/me` `tier` 仍是 `pro`（App 的 Pro 功能照常），但新一期的額度要待付款成功才有。免費用戶的增值額度及創辦人批准的授權不受影響。

**注意：`subscriptionAccess` 為 `true` 時**（最遲約 30 秒生效），每個 `active` 的 Pro 訂閱即時每期得到 HK$50 的用量，`trialing` 的 Pro 訂閱得到 `trialCreditMicros` 與 `includedMicros` 中較少者（即最多 HK$50；Pro 結帳已不會建立試用，只有在 Stripe 後台人手加試用才會出現），都不經創辦人批准，並且計入全域每日上限及 Bedrock 預算（見「全域每日上限的設定」）。100% 折扣的優惠碼令訂閱 `active` 而發票金額為 0，同樣得到 HK$50 的用量。要暫停訂閱給予的用量，建立設定列並把它設為 `false`。更改匯率不會改變 `includedMicros`，HK$ 顯示會隨之改變。

### Stripe 設定

- 每個面額一個港元、一次性的 Price，id 以 `stripeTopUpPriceIds` 提供（見「Stripe id 與合成」）。
- Webhook endpoint 在現有十個事件之外，加入 `refund.created`、`refund.updated`、`refund.failed`、`charge.dispute.created`、`charge.dispute.closed`。已訂閱的 `checkout.session.completed`、`checkout.session.async_payment_succeeded`、`checkout.session.async_payment_failed` 同時用於增值（以 `mode: "payment"` 及 metadata `project: "jarvis"`、`kind: "topup"` 識別）。
- Restricted key 毋須新增權限：增值只建立及讀取 Checkout Session（連同 `line_items`）和 customer；退款及爭議的資料取自 webhook 事件本身，不會另行向 Stripe 查詢。
- **退款以 `refund.*` 事件為來源，不使用 `charge.refunded`。** 原因：每個 `refund.*` 事件的內容就是一筆退款本身，帶有該退款的 id、金額及狀態，可以逐筆、按 id 只處理一次，並且能分辨「已成功」「仍在處理」及「失敗」；`charge.refunded` 的內容是整筆 charge，其中各筆退款的清單（`refunds`）在 Stripe SDK 的型別定義中是可選欄位，相信在這個 API 版本須另行展開才會附帶（未向 Stripe 實測），事件內可靠的只有累計的 `amount_refunded`，而規格訂明不可單憑累計金額推算扣減。只處理事件本身的內容，亦毋須為 restricted key 增加讀取退款的權限。
- Stripe 不保證事件次序。退款或爭議比其購買紀錄先到時，會暫存最多 30 日，待購買入帳後處理。退款失敗的事件比「已成功」的事件先到時，該筆退款不會收回額度（見上文「退款失敗」）；失敗紀錄存放在該筆付款之下（`pi#<付款>`／`failed#<退款>`），不會自動過期。
- 退款或爭議未能寫入帳本時，webhook 回覆非 2xx，由 Stripe 重送；重送時只會套用一次。唯一例外是永遠無法寫入的變更（見下文「單一交易的上限」），會記下標記並回覆成功。

### 資料及排程

- 帳本在 DynamoDB 表 `jarvis-<env>-ai-credits`（客戶自管金鑰加密；prod 啟用時間點還原並保留資料表）。每名用戶的帳戶列、額度、預留、帳目、通知、退款及爭議紀錄都在同一個分割區，每次變動是一個交易，並以帳戶列的版本號防止同時寫入。只有等待購買紀錄的暫存列會自動過期。
- `jarvis-<env>-ai-credit-maintenance` 由 EventBridge 觸發：每 15 分鐘處理逾時的預留；每日香港時間 00:10 處理到期的額度。兩項工作都逐頁讀取索引（每頁 100 項，每次執行最多 20 頁），個別項目失敗不會擋住其後的項目；只要有一項失敗，該次執行便以失敗結束，`jarvis-<env>-credit-maintenance-errors` 警報會觸發，失敗的項目留待下次執行。到期的額度每筆是一個獨立的交易。
- 這一輪新增的儲存欄位（全部是整數金額、數目或 id，沒有任何內容；舊資料列沒有這些欄位時按括號內的預設值讀取）：
  - 額度列 `unrefundedCents`：已收回額度但未退款的港仙（預設 0）。
  - 退款紀錄 `countedCents`（這筆退款計入該額度的港仙；預設是 `hkdCents`）及 `reusedCents`（其中由先前失敗的退款抵銷的港仙；預設 0）。
  - 預留列 `knownCost`：結算兩次失敗時保留的實際用量（模型、區域、token 數目、成本、收費、狀態、延遲）；一般沒有這個欄位。
  - 用量列 `creditCentsE8`，以及期間統計列的 `credit_<功能>` 及 `creditCentsE8_<功能>`：由增值額度支付（及記為欠款）的部分，及其按各筆額度匯率計算的港元價值（港仙 × 10⁸，整數），用來計算 `billed_hkd`；舊資料列沒有時，該部分按期間匯率計算。
- 逾時的預留如果其請求的用量紀錄已經存在（正常流程不會出現：結算時用量紀錄與預留是同一個交易），排程會釋放該預留，不再寫第二筆用量紀錄，亦不扣額度，並記下標記 `hold_already_recorded` 讓創辦人核對。
- **寫入失敗的處理**：帳本的每次變動只有在「另一個寫入搶先更改了同一用戶的資料」（帳戶版本檢查不成立）或 DynamoDB 回報交易衝突時才會重新讀取再試，最多 24 次，仍失敗才回報忙碌。其他原因（另一個條件不成立、節流、驗證錯誤）會立即失敗，並在日誌寫入一行 `credit_write_rejected`，內容只有每項被拒寫入的次序、種類、資料表及 DynamoDB 的原因代碼，沒有用戶、金額或內容。
- **單一交易的上限**：DynamoDB 一個交易最多 100 項寫入。到期處理每筆額度一個交易，不受影響。一筆退款（或敗訴的爭議）如果要從大約 45 筆以上的其他額度扣回不足之數，便會超出上限，永遠無法寫入：這時帳本不作任何變更，記下標記 `change_too_large`（`details` 有種類、退款或爭議 id、額度 id、金額及所需寫入數目），webhook 回覆成功以免 Stripe 反覆重送，須由創辦人人手處理（爭議敗訴的話，該用戶會維持停用直至處理）。一般使用不會遇到：用戶須同時持有數十筆仍有餘額的額度。
- 需要人手處理的事件會寫入帳本的 `#flag` 分割區，並送出 CloudWatch 指標 `Jarvis/Credits` 的 `CreditFlag`；警報 `jarvis-<env>-credit-flag` 及 `jarvis-<env>-credit-maintenance-errors` 經 SNS topic `jarvis-<env>-credit-alerts` 以電郵通知（首次部署後須在電郵內確認訂閱）。同一 topic 亦送出 JARVIS AI 使用權申請的電郵（見「JARVIS AI 營運」的「批准用戶的免費額度」），**所以這個 topic 的訊息含有申請人的電郵地址**。訂閱者只有 `billingAlertEmail`。topic 沒有伺服器端加密：AWS 管理的 SNS 金鑰（`alias/aws/sns`）不可用，因為 CloudWatch 警報不能發送到以它加密的 topic（它的金鑰政策不可更改），這裏的所有警報都會靜默失效；要加密須另建自管 KMS 金鑰並容許 CloudWatch 使用，現時沒有實行。種類：`payment_mismatch`（付款與任何面額不符，沒有入帳）、`currency_mismatch`、`dispute_opened`、`dispute_lost`、`dispute_status_unknown`、`debt_recorded`、`refund_exceeds_purchase`、`refund_reversed`（已收回額度的退款其後失敗或取消，額度不會自動補回；用戶同時收到 `refund_failed` 通知；處理方法見下文「創辦人處理標記的方法」）、`refund_not_applied`（退款先被回報失敗，其後到達的「已成功」事件沒有收回額度；每筆退款只記一次）、`stale_reservation`（按估算收費）、`hold_already_recorded`（逾時的預留已有用量紀錄，已釋放而沒有再收費）、`unfunded_spend`（實際收費超出預留，超出部分沒有扣除）、`change_too_large`（變更超出單一交易上限，沒有寫入）。`debt_recorded` 有兩個來源：退款或爭議敗訴時記下的欠款（`ref` 是退款或爭議 id），以及請求結算時記下的欠款（`ref` 是請求 id，`details` 有 `requestId`、`lotId`、`debtMicros`）。
- **JARVIS 自行承擔的金額有記錄，可以加總。** `unfunded_spend` 的 `details.unfundedMicros` 是確實承擔的金額（已收費金額中，月度額度及增值額度都沒有支付的部分）；同一數字亦寫在該請求的用量列（`unfundedMicros`）及該期的統計列（`unfundedMicros` 累計）。`stale_reservation` 的 `details.absorbedMaxMicros` 是按估算收費時**最多可能**承擔的金額（該請求的最高可能收費減去已收的估算），同一數字亦寫在該用量列（`absorbedMaxMicros`）；實際數字無從得知，因為回覆從未送達伺服器。兩者都是整數微美元、已收費金額。查詢帳本 `#flag` 分割區並按種類加總，即得出總數。請求結算時記為欠款的金額不是 JARVIS 承擔的金額：它記在用量列及統計列的 `debtMicros`，由用戶下一次增值償還。
- 日誌及資料列只有 id、金額、時間及種類，沒有電郵或任何內容。

### 創辦人處理標記的方法

- **`refund_reversed`（退款在額度收回後失敗或被取消）**：款項仍在 JARVIS，用戶的額度已被收回，而且不會自動補回。處理方法是**在 Stripe 重新發出這筆退款**。新的退款成功後，伺服器會以先前已收回的額度抵銷，不會再扣一次：
  - 重新退款的金額與原來相同：不再收回任何額度；用戶收到一則新的「已退款」通知；帳目多一行金額為 0 的 `refund`（表示這筆退款沒有再動用額度）。
  - 金額較大：只就超出的部分收回額度。
  - 金額較小：不再收回額度，餘下未抵銷的金額繼續記在該筆額度上（標記 `details.unrefundedCents` 是記下當時該筆額度未抵銷的總額），留待下一次退款抵銷。
  - 重新發出的退款再次失敗：再有一則 `refund_failed` 通知及一個 `refund_reversed` 標記，金額重新記在額度上，可以再發出一次。
  - 第一次收回額度時已記下的欠款或已從其他額度扣回的部分維持不變（這是用戶已使用的額度，退款最終成功後本應如此）。
- **已知限制**：系統**沒有**「把額度補回給用戶」的工具。如果創辦人決定不再退款，而想把額度還給用戶，只能人手修改帳本資料列（額度的 `remainingMicros`、`refundedCents`、`refundedMicros`、`unrefundedCents`，以及有關的欠款），並自行確保各數字一致；不建議這樣做。
- **`refund_not_applied`**：退款先被回報失敗，其後到達的「已成功」事件沒有收回額度。請在 Stripe 核對該筆退款的最終狀態；如果它確實失敗，毋須處理。
- **`change_too_large`**：見上文「單一交易的上限」。
- **`hold_already_recorded`**：一個逾時的預留已有用量紀錄，已釋放而沒有再收費；請核對該請求的用量紀錄是否正確。

### 暫定規則（由 Claude 決定，創辦人可以更改）

以下六項規則在規格、DECISIONS 及指示中都沒有訂明，現按下表實作。每一項是一個獨立的小函式，並有一個以「provisional default N」命名的測試；要更改決定，只需更改該函式及其測試。

| 編號 | 現行做法 | 函式 | 沒有採用的做法 |
| --- | --- | --- | --- |
| 1 | 未能結算的預留只按輸入估算收費，不收輸出，並標示為估算。可能承擔的上限記在 `absorbedMaxMicros` | `staleHoldUsage`（`pricing.ts`） | 收取整筆預留（最高可能收費）；或完全不收費 |
| 2 | 退款在 Stripe 回報成功後才收回額度。其後失敗或取消時，不自動補回額度，只向用戶顯示 `refund_failed` 通知並通知創辦人；該金額記在額度上，重新發出的退款先抵銷它 | `refundStep`、`planRefundFailed`（`credits.ts`） | 退款一建立即收回額度；或退款失敗時自動補回額度 |
| 3 | 實際收費超出預留的部分，不從額度扣除，亦不記為欠款，由 JARVIS 承擔並記在 `unfundedMicros`；請求獲接納時仍有月度額度的，超出部分計入月度額度 | `beyondHold`（`credits.ts`） | 從用戶其餘額度扣除；或記為欠款 |
| 4 | 額度的匯率取 webhook 處理付款時設定列的匯率；開啟結帳頁時寫在 session 的匯率只供稽核 | `lotRateE4`（`credits.ts`） | 採用開啟結帳頁時向用戶顯示的匯率 |
| 5 | 仍有月度額度時，即使增值餘額不足以支付最高可能收費的餘數，請求仍獲接納；超出的部分計入月度額度，與增值功能出現前相同 | `holdBesideAllowance`（`credits.ts`） | 月度額度與增值餘額合計不足以支付最高可能收費時拒絕請求 |
| 6 | 退款或敗訴的爭議收回額度時，不理會進行中請求的預留（被退款的那筆額度及用來補足的其他額度都一樣）。該請求結算時，欠缺的部分先從其他沒有被預留的額度按使用次序扣除，仍不足才記為欠款，並有獨立的帳目、通知及標記 | `refundTakeable`、`shortOfHold`（`credits.ts`） | 退款時保留已預留的額度，把不足之數即時記為欠款（最初的做法；審查發現通知及欠款數字會偏高，而且用戶在預留釋放前會被擋住，已按 DECISIONS 原文改回）；或由 JARVIS 承擔該請求的收費；或動用其他請求正在預留的額度 |

### 已知限制（維持現狀）

- **月度額度在多個請求同時進行時可以超支。** 月度額度將近用完時，同時到達的多個請求各自以同一個剩餘額度獲接納，實際用量可以超過上限。超出的部分計入月度額度，不會從用戶的增值額度扣除。這是增值功能出現前已有的行為（見上文 `done.period.usedMicros` 的說明），每名用戶每期最多發生一次。
- **`POST /topup` 一律向 Stripe 傳送 `managed_payments: {enabled: false}`**，而訂閱的結帳只在自行結算的情況下傳送。這個參數在現用的 API 版本（`2025-02-24.acacia`）是否獲接受，尚未向 Stripe 實測；若被拒絕，增值會無法開始（不會有款項變動），須在測試模式的實測中確認。
- **通知不能由用戶關閉。** `GET /me` 一直回傳最近 10 則通知，數個月前的退款通知仍會出現。是否顯示、顯示多久，由桌面程式決定（屬於另一個 PR）。

### 法律事項（待創辦人確認）

預付額度只能用於 JARVIS 本身的服務，相信不屬於香港儲值支付工具的發牌範圍；正式收款前建議由律師確認。

## JARVIS AI 上線部署（先 dev，後 prod）

本節是把 JARVIS AI 及增值額度部署到 dev（以 Stripe 測試卡實測）然後 prod 的次序。每一步都只部署一個 stack（`--exclusively`），只用 `jarvis-deploy` profile；所有 stack 在 `ap-southeast-1`（`cdk.json` 的 `primaryRegion`），Bedrock 模型在 `ap-northeast-1`。`npm run deploy:<env>` 會先執行 `scripts/check-bedrock-logging.sh`：`config/jarvis-ai.json` 的 `catalog` 內任何模型所在區域開啟了 Bedrock 調用記錄時拒絕部署。`deploy:prod` 對任何改動都要求在終端機確認。

**次序及原因。** Data（建立 `usage`、`period`、`grants`、`config`、`credits` 五個 AI 資料表；Payment 及 AiProxy 都引用它們的 export，所以必須先部署）→ AiProxy（代理、限制表、警報、該環境的 Bedrock 預算及 kill switch）→ Payment（`/topup`、`/usage`、`/billing/history`、額度排程及 `/me` 的 JARVIS AI 狀態）。AiProxy 放在 Payment 之前：Payment 一部署即開售增值額度；代理未存在時，用戶買了額度亦用不到。Observability stack 不含 Bedrock 預算（預算在 AiProxy stack），上線毋須部署它。

**每個指令都要 Stripe id。** 每次合成都會建立 Payment stack，所以即使只部署 Data 或 AiProxy，亦要先匯出三個 Stripe id 及增值面額的 Price id（見上文「Stripe id 與合成」）。**其後每次部署 Payment stack 都要再提供全部四個值**，否則缺少的會被空字串取代：三個訂閱 id 缺少時合成停止，增值 id 缺少時增值即時停售。

**Bedrock 預算。** 每個環境有自己的預設預算：dev US$20（kill switch 在 US$30）、prod US$200（kill switch 在 US$300），sandbox 維持 US$100。下面的指令不加 `--context bedrockBudgetUsd`，即使用預設值。如要用其他金額，部署 AiProxy 時加 `--context bedrockBudgetUsd=<整數美元>`；其後每次部署該環境的 AiProxy 都要再提供同一個值，否則會回到預設值。預算計算的是整個帳戶的 Bedrock 花費，見「JARVIS AI 營運」。

### 準備（每個環境一次）

```bash
cd infra && npm ci && npm run build
for d in lambda/*/; do [ -f "$d/package.json" ] && (cd "$d" && npm ci); done
```

### dev：Stripe 測試模式

dev 現時沒有 Stripe id，`jarvis/dev/stripe` 仍是建立時的佔位內容。實測前，創辦人在 JARVIS AI Limited 帳戶的 Stripe **測試模式**完成：

1. 建立 restricted 測試金鑰，權限與 live 金鑰相同（Customers write、Checkout Sessions write、Customer portal write、Subscriptions read、Invoices read、Promotion Codes read）。
2. 建立測試 Price：Pro、Team（金額與 live 相同）、一個 Customer portal 設定（`bpc_`），以及 HK$50、HK$100、HK$200 三個港元一次性 Price。
3. 建立測試模式的 webhook endpoint：網址是 `Jarvis-dev-Payment` 的輸出 `StripeWebhookUrl`，API 版本 `2025-02-24.acacia`，訂閱上文「付款設定與 sandbox 驗證」所列的十個事件，以及 `refund.created`、`refund.updated`、`refund.failed`、`charge.dispute.created`、`charge.dispute.closed` 五個事件；複製它的簽章 secret。
4. 把兩個值寫入 secret（只可寫入，讀取被 resource policy 鎖住）：在權限 0600 的暫存檔寫入 `{"webhookSecret":"whsec_...","apiKey":"rk_test_..."}`，然後
   `aws secretsmanager put-secret-value --profile jarvis-deploy --region ap-southeast-1 --secret-id jarvis/dev/stripe --secret-string file://<暫存檔>`，完成後刪除暫存檔。金鑰不可貼在對話、指令行或提交。

### dev：部署

```bash
cd infra
export STRIPE_PRO_PRICE_ID=<測試 Pro price id>
export STRIPE_TEAM_PRICE_ID=<測試 Team price id>
export STRIPE_PORTAL_CONFIGURATION_ID=<測試 portal 設定 id>
export STRIPE_TOPUP_PRICE_IDS='50=<測試 price id>,100=<測試 price id>,200=<測試 price id>'

# 1. Data：新增五個 AI 資料表
npx cdk diff --profile jarvis-deploy --method template --context env=dev --exclusively Jarvis-dev-Data
caffeinate -i npm run deploy:dev -- --exclusively Jarvis-dev-Data

# 2. AiProxy：代理、警報、dev 的 Bedrock 預算及 kill switch
npx cdk diff --profile jarvis-deploy --method template --context env=dev --exclusively Jarvis-dev-AiProxy
caffeinate -i npm run deploy:dev -- --exclusively Jarvis-dev-AiProxy

# 3. Payment：增值、用量、帳目及排程
npx cdk diff --profile jarvis-deploy --method template --context env=dev --exclusively Jarvis-dev-Payment
caffeinate -i npm run deploy:dev -- --exclusively Jarvis-dev-Payment
```

`Jarvis-dev-Registry` 已部署，毋須改動。部署後在電郵中確認兩個新的 SNS 訂閱（`jarvis-dev-ai-alerts` 及 `jarvis-dev-credit-alerts`），否則警報不會送達。

**dev 實測（測試卡）。** 以 debug／QA 版 App 連接 dev，五個值只在指令行設定，絕不寫入 `.env`：`JARVIS_PAYMENT_API`（`Jarvis-dev-Payment` 的 `ApiBaseUrl`）、`JARVIS_COGNITO_DOMAIN`（`Jarvis-dev-Auth` 的 `UserPoolDomainUrl`）、`JARVIS_COGNITO_CLIENT_ID`（`Jarvis-dev-Auth` 的 `UserPoolClientId`）、`JARVIS_AI_PROXY_URL`（`Jarvis-dev-AiProxy` 的 `AiProxyUrl`）及 `JARVIS_ACCOUNTS_ONLY=1`。核對：新帳戶登入後 `/me` 顯示 `state: "none"`（沒有自動試用），以 JARVIS AI 對話得到 402 `not_entitled`；以 `4242 4242 4242 4242` 購買 HK$50，餘額顯示 HK$50.00，對話一次後由增值額度扣減；按「JARVIS AI 營運」的「批准用戶的免費額度」以 `--env dev` 為另一個測試帳戶授出 US$20、30 日，`/me` 顯示 `state: "grant_trial"`，有授權而又有增值額度時，請求先由授權支付，`GET /usage` 的 `funding_source` 可以核對；在 Stripe 測試模式全額退款，額度被收回並出現退款通知。

### sandbox：下次部署時的改變

sandbox 沒有設定列，所以使用 `config/jarvis-ai.json` 的新預設值。與 `main` 比較，下次部署 sandbox 的 AiProxy 及 Payment 後：

- **自動試用停止**：`autoTrialCreditMicros` 由 US$1 改為 0。新的 sandbox 用戶沒有任何免費額度，對話得到 402 `not_entitled`；已送出的自動試用維持至到期。
- 全域每日上限維持 US$10 已收費；Bedrock 預算維持 US$100，kill switch 在 US$150，名稱不變。
- Pro 的月度額度改為 HK$100（12820512 微美元）並成為硬性上限；sandbox 的 `subscriptionAccess` 是 `false`，所以實際上沒有影響。
- 2026-12-04 其後：Pro 額度改為 HK$50（6410256 微美元），`subscriptionAccess` 預設改為 `true`。sandbox 部署後，`active` 的 Pro 訂閱（sandbox 的舊 Stripe 帳戶）每期得到 HK$50 的用量。
- 使用權申請（`POST /me/ai-access-request`）新記下時，經 `jarvis-sandbox-credit-alerts` 發電郵（含申請人電郵地址）；申請人已有有效授權時不發。該函式新增環境變數 `ENV_NAME`、`USER_POOL_ID`、`ACCESS_ALERT_TOPIC_ARN`、`AI_GRANTS_TABLE`，新增權限：該 topic 的 `sns:Publish`、user pool 的 `cognito-idp:AdminGetUser`、grants 表的 `dynamodb:Query`（及資料金鑰的 `kms:Decrypt`）。
- 新增警報 `jarvis-sandbox-access-request-alert-failed`。

AiProxy、Auth、Data、Observability 及 Audit 的 template 除 Lambda 程式外沒有改變。

### prod：部署

prod 的 live webhook endpoint 已存在（網址是 `Jarvis-prod-Payment` 的輸出 `StripeWebhookUrl`），先在 Stripe（live 模式）為它加入上述五個事件；live 金鑰已在 `jarvis/prod/stripe`。

```bash
cd infra
ENV_NAME=prod
live() { aws lambda get-function-configuration --profile jarvis-deploy --region ap-southeast-1 --function-name "jarvis-$ENV_NAME-$1" --query "Environment.Variables.$2" --output text; }
export STRIPE_PRO_PRICE_ID="$(live stripe-checkout STRIPE_PRO_PRICE_ID)"            # 應為 price_1UiErTFnOSzNPaYK0VoYpKJR
export STRIPE_TEAM_PRICE_ID="$(live stripe-checkout STRIPE_TEAM_PRICE_ID)"          # 應為 price_1UiErTFnOSzNPaYKnecynENC
export STRIPE_PORTAL_CONFIGURATION_ID="$(live stripe-portal STRIPE_PORTAL_CONFIGURATION_ID)"  # 應為 bpc_1UiEruFnOSzNPaYKSNm3B3O8
export STRIPE_TOPUP_PRICE_IDS='50=price_1UiErVFnOSzNPaYKHvNeOZWI,100=price_1UiErVFnOSzNPaYKr2fGCH8y,200=price_1UiErWFnOSzNPaYKTRDTX6z0'
echo "$STRIPE_PRO_PRICE_ID $STRIPE_TEAM_PRICE_ID $STRIPE_PORTAL_CONFIGURATION_ID"   # 三個都要與註釋相同才繼續

# 1. Data
npx cdk diff --profile jarvis-deploy --method template --context env=prod --exclusively Jarvis-prod-Data
caffeinate -i npm run deploy:prod -- --exclusively Jarvis-prod-Data

# 2. AiProxy：prod 的 Bedrock 預算預設 US$200，提示在 50%、80%、100%，kill switch 在 150%（US$300）
npx cdk diff --profile jarvis-deploy --method template --context env=prod --exclusively Jarvis-prod-AiProxy
caffeinate -i npm run deploy:prod -- --exclusively Jarvis-prod-AiProxy

# 3. Payment
npx cdk diff --profile jarvis-deploy --method template --context env=prod --exclusively Jarvis-prod-Payment
caffeinate -i npm run deploy:prod -- --exclusively Jarvis-prod-Payment

# 4. Registry（prod 未有；GET /v1/registry 加在 Payment 的 API 上）
npx cdk diff --profile jarvis-deploy --method template --context env=prod --exclusively Jarvis-prod-Registry
caffeinate -i npm run deploy:prod -- --exclusively Jarvis-prod-Registry
```

第 3 步（Payment）同時把 Stripe secret 的讀取鎖擴大至新的 `jarvis-prod-stripe-topup` 函式。部署後確認 `jarvis-prod-ai-alerts` 及 `jarvis-prod-credit-alerts` 的電郵訂閱。

**prod 煙霧測試（部署後、發佈 App 之前）。** 用一個測試帳戶，不用真實用戶：

1. 以 debug／QA 版 App 連接 prod（與上文 dev 實測相同的五個值，改用 prod 的輸出，只在指令行設定），以測試帳戶登入一次。
2. 授出一個小額授權：`node scripts/grant.ts create <測試帳戶電郵> --type trial --usd 1 --days 1 --env prod`。
3. App 顯示的 JARVIS AI 狀態取自 `/me`，核對：`state` 為 `grant_trial`，`includedMicros` 及 `capMicros` 都是 1000000，`hardStop` 為 `true`，`usedMicros` 為 0。
4. 以 JARVIS AI 對話一次，訊息內放一個獨特字詞（例如 `smoke-` 加上幾個隨機字母）。再看 `/me`：`usedMicros` 大於 0 而小於 1000000。
5. 確認日誌沒有內容：下面的指令應該不列出任何事件（只看最近 15 分鐘）。
   ```bash
   aws logs filter-log-events --profile jarvis-deploy --region ap-southeast-1 \
     --log-group-name /aws/lambda/jarvis-prod-ai-proxy --start-time "$(( ($(date +%s) - 900) * 1000 ))" \
     --filter-pattern '"<獨特字詞>"' --query 'length(events)'
   ```
   結果應為 `0`。同一時段不加 `--filter-pattern` 時應有該請求的日誌行（證明查對了日誌群組）。
6. 收回授權：`node scripts/grant.ts list <測試帳戶電郵> --env prod` 取得 grantId，然後 `node scripts/grant.ts revoke <測試帳戶電郵> <grantId> --env prod`。

另可選擇部署 `Jarvis-prod-Auth`：prod 的 app client 仍容許 `ALLOW_USER_SRP_AUTH`，現行程式只容許 refresh token（只經 hosted UI 登入）。這是收緊，app client id 不變；App 不使用 SRP 登入。

**prod 註冊表的發佈。** 發佈要經 GitHub Actions。2026-11-21 Actions 曾因帳單問題停止執行；2026-12-02 Registry 及 CI workflow 已再次成功執行，但發佈前仍先在 Actions 頁確認最近的 run 成功。**沒有人手的替代方法**：簽署私鑰只存在於 GitHub secret `REGISTRY_SIGNING_KEY`（擁有人 2026-11-16 的決定，沒有其他副本），本機無法簽署。Actions 不可用時跳過這一節：帳戶版 App 使用內置的註冊表，不受影響（見本節最後一段）。第 4 步之後：

1. 讀出 `Jarvis-prod-Registry` 的輸出 `RegistryPublisherRoleArn`、`RegistryBucketName` 及 `RegistryUrl`，以及 `Jarvis-dev-Registry` 的 `RegistryUrl`。
2. 在 GitHub 的 environment `registry-prod`（已存在）加入三個變數：`REGISTRY_ROLE_ARN`、`REGISTRY_BUCKET`（prod 的兩個輸出）及 `REGISTRY_DEV_URL`（dev 的 `RegistryUrl`）。現時這個 environment 沒有任何變數，所以 prod 發佈會失敗。
3. 確認 dev 正在提供 `main` 的註冊表（推送至 `main` 後 Registry workflow 的「Publish (dev)」成功）。
4. Actions → Registry → Run workflow（分支 `main`）。prod job 先核對 dev 提供的位元組及簽章與這次簽署的完全相同，然後才發佈。
5. `curl -sD - <prod RegistryUrl> -o /dev/null` 應為 200，並有 `X-Registry-Signature`。

正式版本只在建置時設定了 `JARVIS_REGISTRY_URL` 才會讀取遠端註冊表；沒有設定時只用內置副本，而內置副本已列出 JARVIS AI，所以 prod 註冊表不是帳戶版 App 提供 JARVIS AI 的先決條件，只決定日後的註冊表更新能否不經發佈新版本到達用戶。

**帳戶版（`JARVIS_RELEASE_ACCOUNTS=1`）所需的值。** 全部取自 prod 的 stack 輸出：

| 建置變數 | 來源 |
| --- | --- |
| `JARVIS_PAYMENT_API` | `Jarvis-prod-Payment` 的 `ApiBaseUrl` |
| `JARVIS_COGNITO_DOMAIN` | `Jarvis-prod-Auth` 的 `UserPoolDomainUrl` |
| `JARVIS_COGNITO_CLIENT_ID` | `Jarvis-prod-Auth` 的 `UserPoolClientId` |
| `JARVIS_AI_PROXY_URL` | `Jarvis-prod-AiProxy` 的 `AiProxyUrl`（第 2 步之後才存在） |
| `JARVIS_REGISTRY_URL`（可選） | `Jarvis-prod-Registry` 的 `RegistryUrl`（第 4 步之後才存在） |

```bash
out() { aws cloudformation describe-stacks --profile jarvis-deploy --region ap-southeast-1 --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }
out Jarvis-prod-Payment ApiBaseUrl; out Jarvis-prod-Auth UserPoolDomainUrl; out Jarvis-prod-Auth UserPoolClientId
out Jarvis-prod-AiProxy AiProxyUrl; out Jarvis-prod-Registry RegistryUrl
```

`scripts/release.sh` 以 `set -a` 載入 `.env`，`.env` 內同名的變數會蓋過執行前在指令行匯出的值。所以這些值必須寫在 `.env`，或先從 `.env` 刪除同名的變數；只有 `JARVIS_REGISTRY_URL` 必須只在指令行設定（見 `registry/README.md`）。腳本在確認前會列出三個主機名稱，核對它們是 prod 的主機（不是 sandbox 或 dev）才輸入確認。

## 監察、警報及每日摘要（2026-12-24）

私隱規則適用於以下每一行日誌及每一個指標：只有代碼、錯誤名稱、id、數量及金額；沒有提示或回覆內容、電郵地址、姓名或錯誤訊息。用戶只以 `userHash`（用戶 id 的 16 位雜湊）出現。所有 Lambda 日誌保留 30 日（私隱政策的承諾；以往只有 AI proxy 設定了保留期）。

### 日誌行

| 日誌群組 | 行 | 何時寫入 |
| --- | --- | --- |
| `/aws/lambda/jarvis-<env>-ai-proxy` | `{"event":"converse", userHash, workload, modelId, status, code, inputTokens, outputTokens, billedMicros, latencyMs, meterFailed, requestId, appVersion}` | 每個到達 converse 的請求一行。`status` 是 `ok`、`denied` 或 `error`。只在適用時另有 `detail`（`trial_ended`、`trial_daily_limit`、`deadline`）、`fallbackFrom` 及 `fallbackReason`（主模型開啟失敗、由後備模型完成時：失敗的模型，以及 HTTP 狀態或錯誤名稱） |
| 同上 | `{"event":"edge","code":"unauthenticated"\|"not_found"\|"internal_error"}` | 請求在 converse 之前結束 |
| 同上 | `{"event":"config_invalid"}` | 每次讀到無效的設定列（每個容器最多每 30 秒一行），即全域暫停期間持續出現 |
| 同上及 `/aws/lambda/jarvis-<env>-me` | `auto_trial_created`、`auto_trial_refused`（附 `reason`） | 建立或拒絕自動試用 |
| `/aws/lambda/jarvis-<env>-me` | `{"event":"me", userHash, appVersion}` | `GET /me` 每次成功。`appVersion` 在 App 沒有送出版本標頭時是 `null` |
| 同上 | `{"event":"me_failed","code":"user_row"\|"internal"}` | `GET /me` 回應 5xx |
| 四個 Stripe 函數 | `{"event":"billing_failed", fn, statusCode, code, ...}` | checkout、top-up、portal 及 webhook 每一個非 2xx 回應（取代以往的 `Billing operation failed`）。可附 `userHash`、`errorName`、`stripeType`、`stripeCode`、`stripeRequestId`、`stripeEventId`、`stripeEventType` |
| `/aws/lambda/jarvis-<env>-stripe-webhook` | `{"event":"webhook_invalid_signature"}` | 簽署不符。同一請求另有一行 `billing_failed`（400 `invalid_signature`） |
| `/aws/vendedlogs/apigateway/jarvis-<env>-payments` | `{requestId, routeKey, status, responseLatency, integrationStatus}` | 控制面 API 的每個請求。沒有來源 IP、user agent 或任何身份資料 |

### 指標

- 由 Lambda 直接寫入（EMF，維度 `Env`）：`Jarvis/AiProxy` 的 `GlobalDailyHalfReached`、`GlobalDaily80Reached`、`GlobalDailyCeilingReached`（當日全體收費合計到達每日上限的 50%、80%、100%）及 `UserDailyHighSpend`（單一用戶當日收費到達每日上限的四分之一，取代 `UserDailyBilledOver20`）；`Jarvis/Billing` 的 `BillingFailure`（狀態 500 或以上，`paused` 除外；另有維度 `Env`＋`Function`）及 `WebhookInvalidSignature`。
- 由 metric filter 從日誌計算（環境在指標**名稱**內，例如 `Served-prod`）：`Jarvis/AiProxy` 的 `Served`、`Denied`、`DeniedByCode`（維度 `Code`）、`HandledErrors`、`MeterFailed`、`BilledMicros`（數值是微美元，一小時的總和即該小時的收費）、`Fallback`、`EdgeRejected`（維度 `Code`）、`ConfigInvalid`、`TrialCreated`、`TrialRefused`、`MeFailed`；`Jarvis/Billing` 的 `ApiThrottled`。名稱集中在 `lib/metric-names.ts`，測試核對儀表板的每個自訂指標都有堆疊發布。

### 警報（prod 共 31 個，全部發電郵）

AI proxy 堆疊的警報經 `jarvis-<env>-ai-alerts`，Payment 堆疊的經 `jarvis-<env>-credit-alerts`，每日摘要的經 `jarvis-<env>-alerts`。門檻是「一個時段內的總和」。

| 警報（`jarvis-<env>-` 之後） | 門檻 | 意思及處理 |
| --- | --- | --- |
| `ai-global-daily-half`、`ai-global-daily-80` | 1 次／5 分鐘 | 當日 AI 收費合計到達每日上限的 50%、80%。到 100%（`ai-global-daily-ceiling`）所有請求會暫停至翌日香港時間。先看每日摘要的「Highest billed accounts」；如屬正常增長，按下文設定列程序以 `CAP` 提高上限 |
| `ai-user-daily-high-spend` | 1 次／5 分鐘 | 一名用戶一日內收費到達每日上限的四分之一。行內有 `userHash`；按「濫用處理」核對 |
| `ai-denied` | 5 次／15 分鐘 | 被拒絕的請求。在儀表板「Refusals by code」看是哪個代碼：`not_entitled` 多是試用結束（轉化機會），`rate_limited` 可能是濫用或 App 錯誤，`paused` 即服務已暫停 |
| `ai-fallback` | 3 次／15 分鐘 | 主模型開啟失敗、由後備模型完成。日誌的 `fallbackReason` 說明原因（例如 `ThrottlingException`） |
| `ai-handled-errors`、`ai-proxy-errors`、`ai-edge-internal-error` | 2、1、1 次／5 分鐘 | 請求失敗、Lambda 未處理的錯誤（崩潰、逾時或部署損壞）、進入 converse 前的內部錯誤 |
| `ai-config-invalid` | 1 次／5 分鐘 | 設定列無效，**所有請求已暫停**。立即按設定列程序修正；程序會先以 `parseConfig` 驗證才寫入 |
| `ai-trial-refused`、`ai-trial-created-surge` | 1 次／5 分鐘、25 次／小時 | 自動試用被拒（當日名額已滿）；一小時內大量新試用，可能是批量註冊 |
| `ai-meter-failed`、`ai-proxy-throttles`、`ai-proxy-invocations-flood` | 既有 | 不變 |
| `me-failed`、`me-errors`、`api-5xx` | 1 次／5 分鐘 | `GET /me` 回應 5xx、函數未處理的錯誤、控制面 API 回應 5xx：已登入的用戶載入不到帳戶 |
| `billing-failure` | 1 次／5 分鐘 | checkout、top-up、portal 或 webhook 回應 5xx。看該函數日誌的 `billing_failed` 行（`stripeType`、`stripeCode`） |
| `webhook-invalid-signature` | 1 次／5 分鐘 | webhook 簽署不符：signing secret 錯誤（輪換後或新 endpoint），或有人呼叫該網址。付款不會入帳，須立即處理 |
| `stripe-*-errors`、`ai-access-request-errors`、`ai-history-errors` | 1 次／5 分鐘 | 該函數未處理的錯誤 |
| `api-throttled` | 20 次／5 分鐘 | 路由節流拒絕了請求（HTTP 429）。各路由現有獨立配額：讀取類 50／秒，呼叫 Stripe 的 10／秒，webhook 50／秒 |
| `ops-digest-errors` | 1 次／5 分鐘 | 每日摘要未能寄出 |

門檻是為現時的用量（每日數十個請求）而設。用量增長後 `ai-denied` 及 `ai-handled-errors` 會變得頻密，屆時應提高門檻，不要習慣忽略電郵。

### 儀表板

CloudWatch 儀表板 `jarvis-<env>`：AI 請求及拒絕代碼；自動試用、邊緣拒絕、模型後備；每小時收費、每日支出水平、proxy 延遲及並行數；各函數的錯誤與節流及控制面 API；帳單失敗、webhook 簽署、`GET /me` 失敗；Bedrock（東京區）呼叫及節流；prod 另有安裝檔及更新的下載量（`jarvis-releases`，ap-east-1）。

### 每日摘要

函數 `jarvis-<env>-ops-digest` 以 CloudWatch Logs Insights 查詢剛結束的香港日，把結果以純文字電郵發到 `jarvis-<env>-alerts`：新試用、活躍帳戶（當日成功呼叫過 `GET /me` 的帳戶數）、請求數（成功、被拒、失敗）、收費合計及佔每日上限的百分比；其下只在有內容時列出按工作類型的用量、收費最高的五個帳戶（`userHash`）、拒絕代碼、後備、邊緣拒絕、試用被拒、`/me` 失敗及帳單失敗。查詢失敗的項目顯示 `not available`，不會當作零。

- prod 每日香港時間 00:05 自動執行；sandbox 及 dev 沒有排程。
- 人手執行（任何環境），可指定某一日結束後的時間以補發該日的摘要：

```bash
aws lambda invoke --profile jarvis-deploy --region ap-southeast-1 --function-name jarvis-<env>-ops-digest \
  --cli-binary-format raw-in-base64-out --payload '{"time":"2026-12-25T16:05:00Z"}' /dev/null
```

- 摘要的百分比以 `config/jarvis-ai.json` 的 `globalDailyCapMicrosByEnv` 計算。若以設定列的 `CAP` 另行設定上限，百分比不會跟隨；長期更改應改這個檔案並重新部署。
- 十五條查詢已於 2026-12-24 以 prod 的真實日誌核對（唯讀）。

### 濫用處理

1. 由警報或每日摘要取得 `userHash`，在 proxy 日誌查看該帳戶的請求（`filter userHash = "<hash>"`）。日誌沒有電郵；要對應到帳戶，須在用量表或授權表以用戶 id 查核。
2. 停止一個帳戶的試用：`node scripts/grant.ts list <電郵或用戶 id> --env prod`，然後 `node scripts/grant.ts revoke <電郵或用戶 id> <grantId> --env prod`（見上文「創辦人授權指令」）。被撤銷的帳戶不會再得到第二次試用，App 會顯示試用已結束。
3. 停止所有人：按下文設定列程序設 `PAUSE=true`；Bedrock 預算的 kill switch 是最後防線。
4. 大量新帳戶（`ai-trial-created-surge`）：以 `TRIAL_SLOTS=<數目>` 降低每日名額，或 `TRIALS=off` 暫停自動試用。

### 成本

每個環境新增約 21 個警報（每個每月 US$0.10）及約 20 個自訂指標（只在有資料的小時計費）；儀表板超過 50 個指標，每月 US$3。prod 每月約增加 US$5 至 8，沒有流量的環境約 US$2。

### 部署次序（先 sandbox，後 prod）

每個 cdk 指令都須先匯出三個 Stripe id（見「Stripe id 與合成」）。Observability 現在依賴 Payment 的匯出值，須在 Payment 之後部署。

```bash
# 每一步先 diff 後 deploy，一律加 --exclusively；<env> 先 sandbox 後 prod
for STACK in Auth Data Payment AiProxy Registry Observability; do   # sandbox 沒有 Registry
  npx cdk diff --profile jarvis-deploy --method template --context env=<env> --exclusively Jarvis-<env>-$STACK
done
```

2026-12-24 對 prod 的 diff（唯讀）：六個堆疊有改動，沒有任何資源會被取代；唯一被刪除的是 `UserDailyOver20Alarm`（由 `UserDailyHighSpendAlarm` 取代）。部署任何環境的 Auth 堆疊時，應先確認 diff 內 app client 的登入方式只有 hosted UI（authorization code + PKCE）及 refresh token，與 `lib/auth-stack.ts` 一致；App 只經 hosted UI 登入，不受影響。

部署後核對：

1. 以測試帳戶登入並送出一則訊息：proxy 日誌的 `converse` 行有 `requestId`；`/me` 日誌有一行 `me`。
2. `aws logs describe-log-groups --log-group-name-prefix /aws/lambda/jarvis-<env>`：每個群組的保留期都是 30。
3. 人手執行一次每日摘要，確認收到電郵，而且沒有項目是 `not available`（否則多半是 `logs:StartQuery` 的權限或日誌群組名稱不符）。
4. 確認三個 topic 的電郵訂閱都是已確認狀態。

## JARVIS AI 營運（kill switch、全域暫停、安全服務）

以下指令一律加 `--profile jarvis-deploy`，region 為 `ap-southeast-1`（Bedrock 與 Budgets 以外的資源都在這裡）。`<env>` 為 `sandbox` / `dev` / `prod`。

**Bedrock 月度預算及 kill switch。** 每個環境的 `Jarvis-<env>-AiProxy` stack 各有一個 Bedrock 月度預算、一個 kill switch（managed policy，Deny `bedrock:InvokeModel*`）及一個 budget action。實際花費超過預算的 50%、80% 及 100% 時以電郵通知創辦人；到 150% 時，budget action 自動把該環境的 kill switch 掛到該環境的 role `jarvis-<env>-ai-proxy`，該環境的所有 AI 請求隨即失敗（502 `model_unavailable`）。budget action 只可以把自己環境的 policy 掛到自己環境的 role，所以一個環境的 kill switch 不會停止另一個環境。

| 環境 | 預算名稱 | kill switch policy |
| --- | --- | --- |
| sandbox | `jarvis-bedrock-monthly` | `jarvis-bedrock-kill-switch` |
| dev | `jarvis-dev-bedrock-monthly` | `jarvis-dev-bedrock-kill-switch` |
| prod | `jarvis-prod-bedrock-monthly` | `jarvis-prod-bedrock-kill-switch` |

sandbox 沿用首次部署時的名稱。預算金額的預設值按環境而定：sandbox US$100、dev US$20、prod US$200（`lib/ai-proxy-stack.ts` 的 `DEFAULT_BEDROCK_BUDGET_USD`）。部署 AiProxy stack 時以 `--context bedrockBudgetUsd=<1 至 10000 的整數美元>` 更改；之後每次部署該環境的 AiProxy stack 都要再提供同一個值，否則會回到該環境的預設值。

**三個預算計算的都是整個 AWS 帳戶的 Bedrock 花費。** 三個環境在同一個帳戶（`759626151650`），而 Bedrock 的帳單沒有環境之分，預算只能以服務（`Amazon Bedrock`）篩選。所以 prod 的花費會計入 dev 及 sandbox 的預算，反之亦然：預算較低的環境會較早觸發 kill switch，但只會停止它自己。例如 dev 的預算是 US$20 而 prod 一個月用了 US$30，dev 的 kill switch 便會觸發，prod 不受影響；各預算的提示電郵亦會因其他環境的花費而發出。上線後 prod 有正常用量時，dev 的 US$20 預算（US$30 觸發）每月很早便會觸發 dev 的 kill switch；要在 dev 測試時，先以較高的 `--context bedrockBudgetUsd` 部署 dev 的 AiProxy，或按下文卸下 dev 的 kill switch。每個環境自己的花費另有該環境的全域每日上限（見下文）限制。

確認超支原因並決定恢復後（把 `<env>` 換成環境名稱；sandbox 的 policy 及預算名稱見上表）：

```bash
# 1. 把 kill switch 從 proxy role 卸下，該環境的 AI 即時恢復
aws iam detach-role-policy --profile jarvis-deploy \
  --role-name jarvis-<env>-ai-proxy \
  --policy-arn arn:aws:iam::759626151650:policy/jarvis-<env>-bedrock-kill-switch

# 2. action 已觸發後狀態不會自動回到待命；如需讓它能再次觸發，先查 action id 再 reset
aws budgets describe-budget-actions-for-budget --profile jarvis-deploy \
  --account-id 759626151650 --budget-name jarvis-<env>-bedrock-monthly
aws budgets execute-budget-action --profile jarvis-deploy \
  --account-id 759626151650 --budget-name jarvis-<env>-bedrock-monthly \
  --action-id <ACTION_ID> --execution-type RESET_BUDGET_ACTION
```

若本月花費仍高於 150%，reset 後 action 可能立即再次觸發；先處理花費來源，或接受它再次封鎖。不要為了繞過它而移除 policy 或預算。

**為所有人暫停 AI，或調整全域每日上限。** 兩者都在 DynamoDB 表 `jarvis-<env>-ai-config`，鍵為 `{"config": "current"}` 的那一列，設定以 JSON 字串存放在 `body` 欄位內：`globalPause`（`true` 即暫停，請求回 503 `paused`）及 `globalDailyCapMicros`（當日香港時間所有用戶合計的 billed 微美元上限，整數；列內沒有這個欄位時用該環境的預設：prod 20000000、dev 5000000、sandbox 10000000，即已收費 US$20、US$5、US$10）。同一列亦有 `autoTrialCreditMicros`、`autoTrialDays` 及 `autoTrialMaxPerDay`（自動試用的額度、日數及每日名額）以及 `multiplierBps`（收費倍數，20000 即 2 倍）；設定列一旦存在，列內的值會蓋過 `config/jarvis-ai.json` 的預設值，而且列內缺少任何一個自動試用欄位即代表自動試用關閉。proxy 最多快取 30 秒，`/me` 每次重讀，毋須部署；改動最遲約 30 秒生效。

```bash
# 1. 在 infra/ 內把現有的列存成 ai-config-item.json；內容為 null 代表尚未建立，第 2 步會改用 defaults
aws dynamodb get-item --profile jarvis-deploy --region ap-southeast-1 \
  --table-name jarvis-<env>-ai-config --key '{"config":{"S":"current"}}' \
  --query Item --output json > ai-config-item.json

# 2. 以現有列的 body 為底（列不存在時用 config/jarvis-ai.json 的 defaults，但不寫入 globalDailyCapMicros，
#    令該環境繼續使用自己的預設上限；加 CAP 時才寫入），只修改指定的欄位，
#    其餘欄位原樣保留，結果寫回 ai-config-item.json。指令前不加變數即不作任何修改。
#    暫停：在指令前加 PAUSE=true；恢復：加 PAUSE=false；改上限：加 CAP=<微美元整數>（例如 CAP=5000000 即 US$5）
#    關閉自動試用：加 TRIALS=off（把 autoTrialCreditMicros 設為 0）；開啟：加 TRIALS=on TRIAL_CREDIT=<微美元整數>（例如 1000000 即 US$1，最多 20000000；列內已有的日數及每日名額原樣保留，沒有才用 defaults 的值）
#    改自動試用的每日名額：加 TRIAL_SLOTS=<1 至 1000 的整數>
#    寫回之前，結果會先經 proxy 自己的檢查（parseConfig）：通不過即停止，ai-config-item.json 不會被改動，第 3 步不可執行
node -e 'const fs=require("fs");const row=JSON.parse(fs.readFileSync("ai-config-item.json","utf8"));const defaults=require("./config/jarvis-ai.json").defaults;const {globalDailyCapMicros:_envCap,...shipped}=defaults;const d=row?JSON.parse(row.body.S):{...shipped};if(process.env.PAUSE&&!["true","false"].includes(process.env.PAUSE))throw new Error("PAUSE must be true or false");if(process.env.PAUSE)d.globalPause=process.env.PAUSE==="true";if(process.env.CAP)d.globalDailyCapMicros=Number(process.env.CAP);if(d.globalDailyCapMicros!==undefined&&(!Number.isSafeInteger(d.globalDailyCapMicros)||d.globalDailyCapMicros<=0))throw new Error("CAP must be a positive integer");if(process.env.TRIALS&&!["on","off"].includes(process.env.TRIALS))throw new Error("TRIALS must be on or off");if(process.env.TRIALS==="off")d.autoTrialCreditMicros=0;if(process.env.TRIALS==="on"){const c=Number(process.env.TRIAL_CREDIT);if(!/^\d+$/.test(process.env.TRIAL_CREDIT??"")||c<1||c>20000000)throw new Error("TRIALS=on needs TRIAL_CREDIT from 1 to 20000000");d.autoTrialCreditMicros=c;for(const k of ["autoTrialDays","autoTrialMaxPerDay"])if(d[k]===undefined)d[k]=defaults[k]}if(process.env.TRIAL_SLOTS){const n=Number(process.env.TRIAL_SLOTS);if(!/^\d+$/.test(process.env.TRIAL_SLOTS)||n<1||n>1000)throw new Error("TRIAL_SLOTS must be from 1 to 1000");d.autoTrialMaxPerDay=n}if(!require("./test-support/load-ts.cjs").loadTs("lambda/ai-proxy/config.ts").parseConfig(d))throw new Error("The row would not validate: the proxy would pause everyone. Nothing was written.");fs.writeFileSync("ai-config-item.json",JSON.stringify({config:{S:"current"},body:{S:JSON.stringify(d)}}))'

# 3. 整列寫入
aws dynamodb put-item --profile jarvis-deploy --region ap-southeast-1 \
  --table-name jarvis-<env>-ai-config --item file://ai-config-item.json
```

`body` 必須是完整、有效的設定，不可只寫 `globalPause` 或 `globalDailyCapMicros` 兩個欄位；內容無效時 proxy 會失效關閉（fail closed），等同全域暫停。列不存在時 proxy 使用 `config/jarvis-ai.json` 的 defaults，所以只有要暫停、改上限或更改自動試用時才需建立這一列。`ai-config-item.json` 寫入後即可刪除，不要提交。

**設定列會凍結該環境的其他預設值。** 列不存在時，該環境使用 `config/jarvis-ai.json` 的現行預設值，部署新版本即會更新（例如 Pro 的 `includedMicros`、價格及模型）。上面第 2 步在列不存在時，會把當時的全部預設值（每日上限除外，它仍按環境預設，除非加了 `CAP`）複製入列；其後即使部署新的預設值，該環境仍使用列內的舊值，直至再寫一次該列（列內的值以 `config/jarvis-ai.json` 為準手動更新）。所以只有確實要暫停、改上限或更改自動試用時才建立這一列；建立前先確認列內的其他欄位就是想要的值。

**全域每日上限的設定。** 每個環境有自己的設定表（`jarvis-<env>-ai-config`），所以上限本來就是按環境設定的：用上面三個步驟，在第 2 步加 `CAP=<微美元整數>`。上限按香港日計算所有用戶已收費金額的合計（不是 AWS 成本；以 2 倍收費計，US$10 已收費約等於 US$5 的 Bedrock 成本），到達後該環境所有請求回應 503 `paused`，直至香港時間翌日。DECISIONS 所訂的「上限 = 有使用權的活躍用戶數 × 每名用戶每日上限」並沒有自動計算：伺服器沒有每名用戶的每日上限（`registry.json` 的 `managed.per_user_daily_cap` 只是記錄，代理不會讀取；每名用戶每日只在超過已收費 US$20 時發出警報），上限是一個固定數字，須由創辦人隨用戶數目調整。

**每個環境的預設上限。** 設定列不存在、或列內沒有 `globalDailyCapMicros` 時，代理按自己的環境（Lambda 的 `ENV`）使用 `config/jarvis-ai.json` 的 `globalDailyCapMicrosByEnv`；不在表內的環境用 `defaults` 的 US$10。設定列寫明的上限優先。計算方法：已收費 = 2 × Bedrock 成本，所以每日成本 = 上限 ÷ 2；kill switch 在預算的 150%；每日都到達上限時，觸發 kill switch 所需日數 = kill switch ÷ 每日成本。

| 環境 | 每日上限（已收費） | 每日成本 | kill switch（成本） | 每日都到上限時觸發所需日數 |
| --- | --- | --- | --- | --- |
| prod | US$20 | US$10 | US$300（預算 US$200） | 300 ÷ 10 = 30 日 |
| dev | US$5 | US$2.50 | US$30（預算 US$20） | 30 ÷ 2.5 = 12 日 |
| sandbox | US$10 | US$5 | US$150（預算 US$100） | 150 ÷ 5 = 30 日 |

**預算計算的是整個帳戶的 Bedrock 花費**（三個環境合計）。三個環境每日都到達上限時，合計每日成本 US$17.50：dev 的 kill switch 在第 2 日觸發（30 ÷ 17.5 ≈ 1.7，只停用 dev），prod 的在第 18 日觸發（300 ÷ 17.5 ≈ 17.1）。

上限計算該環境所有用戶的合計，包括已付款的增值用戶，到達後**所有**請求回 503 `paused`，直至香港時間翌日。prod 的 US$20 已收費等於四個自動試用帳戶（每個 US$5）在同一日用完全部試用額度；所以這是上線初期的保守值。2026-12-24 起，合計到達上限的 50% 及 80% 時各有一個警報，單一用戶到達上限的四分之一（prod 即 US$5）時亦有警報，可在暫停發生前處理。付費用戶增加、或有用戶回報 `paused` 時，以設定列提高（例如 `CAP=50000000`：每日成本 US$25，kill switch 最快第 12 日觸發），提高前先按上表重新計算日數。

免費額度由創辦人逐個批准（每人 US$20 已收費、30 日，即最多約 US$10 成本），所以送出多少由批准的人數決定；增值用戶則已預付，並按 2 倍收費。**真正的硬性限制是月度預算的 kill switch**，觸發後該環境**所有**用戶（包括已付款的增值用戶）停用至人手卸下為止。同一個月內獲批准而又全數用完的用戶如超過約 30 人（30 × US$10 = US$300），單是免費額度已足以觸發 prod 的 kill switch；批准人數接近這個數目之前，先提高 prod 的預算，並留意 50%、80% 的預算提示電郵。

**批准用戶的免費額度（推廣：US$20、30 日）。** 自動試用預設關閉，新用戶沒有任何免費額度，對話得到 402 `not_entitled`；他們有兩個選擇：申請免費測試額度（由創辦人批准），或購買增值額度。亦可使用自己的 API key。

**申請通知。** 用戶以 `POST /me/ai-access-request` 申請時，伺服器在 `user-meta` 記下時間（每名用戶每 24 小時最多一次）。只有新記下的申請會經該環境的 SNS topic `jarvis-<env>-credit-alerts` 發一封電郵給 `billingAlertEmail`；24 小時內重複的申請不會再發；申請人已有有效授權時，申請照樣記下，但不發電郵（讀取授權失敗時照發）。電郵內容只有：環境、申請時間、Cognito user id、**申請人的電郵地址**，以及批准指令。**這封電郵含有申請人的電郵地址**，不要轉寄或貼到公開地方。讀不到申請人的電郵時，電郵照發，該欄寫「（未能讀取）」。發送失敗或太慢不影響申請（用戶仍得到 200，申請已記下）：Cognito 及 SNS 每次呼叫最多試 2 次，每次 1.5 秒沒有回應即放棄，整個通知最多等 3 秒。失敗時記錄一行日誌 `access_request_alert_failed`（環境、用戶 id 的雜湊、步驟 `email`、`publish` 或 `deadline`、錯誤名稱；沒有電郵地址），同一行以 EMF 計入指標 `Jarvis/AccessRequests` 的 `AlertFailed`，警報 `jarvis-<env>-access-request-alert-failed`（5 分鐘內有 1 次即觸發）經同一 topic 通知。SNS 本身故障時這個警報亦可能送不到，所以收不到電郵時，以下面的 `pending` 查看。

**批准步驟。** 用戶須先登入一次（令 user pool 內有該帳戶），然後：

```bash
cd infra && (cd lambda/me && npm ci)

# 待批准的申請（只讀）：有申請、而沒有有效授權的用戶，最早的先列出，每人附批准指令
node scripts/grant.ts pending --env prod

# 批准一名用戶：US$5 已收費用量、30 日（申請電郵內的指令相同，在 repo 根目錄執行）。可用電郵或 Cognito user id。
# 2026-12-03 創辦人決定：AWS credit 是預算時，每名獲批用戶最多 US$2.50 AWS 成本（2 倍收費）。輕度使用約可用一個月。
# 會先顯示帳戶狀態及將寫入的列，prod 須輸入 prod 才寫入
node scripts/grant.ts create <user-id-或電郵> --type trial --usd 5 --days 30 --env prod
node scripts/grant.ts list   <user-id-或電郵> --env prod                                # 核對
node scripts/grant.ts revoke <user-id-或電郵> <grantId> --env prod                      # 收回
```

`--env` 預設是 `sandbox`，批准 prod 用戶時必須加 `--env prod`。`--usd` 是已收費美元（最多 100），`--days` 最多 366；兩者都沒有預設值，每次都要寫明。授權是硬性上限：用完或到期後回 402，不會收費。已有授權的用戶再獲授權時，以最新建立的一筆為準。申請時間在 `/me` 的 `accessRequestedAt` 回報給 App，批准後不會自動清除；`pending` 以有沒有有效授權判斷，所以已批准的用戶不會再列出，授權到期後如曾申請則會再列出。

**重新開啟自動試用。** 依上面三個步驟，在第 2 步的指令前加 `TRIALS=on TRIAL_CREDIT=<微美元整數>`；關閉則加 `TRIALS=off`。寫入後最遲約 30 秒生效。開啟時任何能登入的人都可以得到試用（每日最多 `autoTrialMaxPerDay` 人），所以只在確實要公開送出時使用。

**GuardDuty 與 IAM Access Analyzer 不在 CDK 內，須用 CLI 在 `ap-southeast-1` 與 `ap-northeast-1` 各啟用一次**（每個 region 各自獨立；GuardDuty 未啟用時，finding 警報規則不會收到任何事件）：

```bash
for r in ap-southeast-1 ap-northeast-1; do
  aws guardduty create-detector --enable --region "$r" --profile jarvis-deploy
  aws accessanalyzer create-analyzer --type ACCOUNT \
    --analyzer-name jarvis-account-analyzer --region "$r" --profile jarvis-deploy
done
```

指令重複執行會因已存在而報錯，這是正常的；先用 `aws guardduty list-detectors` 與 `aws accessanalyzer list-analyzers` 查看是否已啟用。

警報涵蓋範圍有限：GuardDuty finding 的警報規則只存在於 `ap-southeast-1`；`ap-northeast-1` 的 GuardDuty finding 及所有 IAM Access Analyzer finding 只會出現在 console，不會發出電郵，須定期手動查看。
