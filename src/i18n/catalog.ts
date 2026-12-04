export type UiLocale = 'en' | 'zh-HK';

const messages = {
  navAutomation: ['Automation', '工作總覽'], navMail: ['Mail', '電郵工作區'], navCalendar: ['Calendar', '日曆'], navNotes: ['Notes', '筆記'], navGitHub: ['GitHub', 'GitHub'], navAutomations: ['Automations', '自動排程'], navConnections: ['Connections', '連接服務'], navSettings: ['Settings', '設定'], navAssistant: ['Assistant', 'AI 助理'], navResult: ['Result', '結果'], navHowTo: ['How to use', '使用教學'],
  appNavigation: ['App navigation', 'JARVIS 主導覽'], hideSidebar: ['Hide sidebar', '收起側邊欄'], showSidebar: ['Show sidebar', '顯示側邊欄'], newTask: ['New task', '新增工作'], searchCommands: ['Search and commands', '搜尋與指令'], recentTasks: ['Recent tasks', '最近工作'], tasksAppear: ['Tasks you start will appear here.', '已開始的工作會顯示於此。'], newResult: ['New result', '有新結果'], openWork: ['Open work', '已開啟的工作區'], pinned: ['pinned', '已固定'], pinHint: ['double-click to pin', '按兩下固定分頁'], closeTab: ['Close {title}', '關閉「{title}」分頁'], newTaskTab: ['New task tab', '新增工作分頁'],
  deleteConversation: ['Delete conversation', '刪除對話'], deleteConversationConfirm: ['Delete this conversation?', '刪除此對話？'], deleteConversationHint: ['Its messages are removed from this Mac. Drafts or events it created are kept.', '對話內容會從此 Mac 刪除；已建立的草稿或活動會保留。'], deleteConfirm: ['Delete', '刪除'], deleteCancel: ['Cancel', '取消'], conversationDeleted: ['Conversation deleted.', '已刪除對話。'], deleteWhileBusy: ['Wait for the assistant to finish before deleting.', '請等待助理完成目前工作後再刪除。'],
  english: ['English', '英文'], cantonese: ['繁體中文（香港）', '繁體中文（香港）'],
  save: ['Save', '儲存'], saved: ['Saved', '已儲存'], clear: ['Remove', '移除'], loading: ['Loading…', '載入中…'], retry: ['Retry', '重試'], refresh: ['Refresh', '重新整理'], refreshing: ['Refreshing…', '重新整理中…'], syncing: ['Syncing…', '同步中…'], noRun: ['Never', '從未執行'], localTime: ['Local time', '本機時間'], statusActive: ['Active', '運行中'], statusPaused: ['Paused', '已暫停'], statusFailed: ['Failed', '失敗'], statusRunning: ['Running', '執行中'], statusEnabled: ['Enabled', '已啟用'],
  // The "Create an automation" panel (src/components/cron/ConversionFlow.tsx).
  automationCreateTitle: ['Create an automation', '建立自動排程'], automationCreateHint: ['Describe the task and timing, then review the interpreted schedule before saving.', '描述工作內容及時間，儲存前先檢視 JARVIS 理解的排程。'],
  automationRequestLabel: ['Schedule request', '排程要求'], automationRequestExample: ['Every weekday at 9am, sync my calendar', '逢星期一至五早上九時同步日曆'],
  automationInterpreting: ['Interpreting…', '正在理解…'], automationReview: ['Review schedule', '檢視排程'],
  automationAction: ['Action', '執行項目'], automationSchedule: ['Schedule', '排程'], automationScheduleExpression: ['View schedule expression', '查看排程表達式'], automationTimezone: ['Timezone', '時區'], automationNextRuns: ['Next runs', '未來執行時間'], automationCalculating: ['Calculating…', '計算中…'],
  automationEdit: ['Edit request', '修改要求'], automationCreating: ['Creating…', '建立中…'], automationCreate: ['Create automation', '建立排程'],
  // The six jobs an automation can run (VALID_ACTIONS, src-tauri/src/commands/cron.rs).
  automationActionEmailSync: ['Sync mail', '同步郵件'], automationActionCalendarSync: ['Sync Calendar', '同步日曆'], automationActionDeadlineMonitor: ['Check deadlines', '檢查即將到期的工作'], automationActionNotionSync: ['Sync Notion', '同步 Notion'], automationActionGithubDigest: ['Sync GitHub', '同步 GitHub'], automationActionAutoArchiveEmails: ['Archive mail by your rules', '按你的規則封存郵件'],
  countEvents: ['{count} events', '{count} 個活動'], countSynced: ['{count} synced', '已同步 {count} 項'], countTotal: ['{count} total', '共 {count} 項'],
  accountMenu: ['Account menu', '帳戶選單'],
  accountSection: ['Account', '帳戶'], accountSignedOut: ['Sign in to view your plan, upgrade to Pro or manage your subscription.', '登入後可查看方案、升級至 Pro 或管理訂閱。'], accountSignedOutJarvisAi: ['Sign in to use JARVIS AI. Your own API keys work without an account.', '登入後可使用 JARVIS AI。使用自己的 API 密鑰則無須帳戶。'], accountUnavailable: ['Accounts are not available in this build.', '此版本未提供帳戶功能。'],
  signIn: ['Sign in', '登入'], signOut: ['Sign out', '登出'], signOutConfirm: ['Sign out of JARVIS on this Mac? Your browser opens to finish signing out. Your mail, chats, settings and AI keys stay on this Mac.', '要在此 Mac 登出 JARVIS 嗎？瀏覽器會開啟以完成登出。你的郵件、對話、設定及 AI 密鑰會保留在此 Mac。'], signInGoogle: ['Continue with Google', '使用 Google 繼續'], signInEmail: ['Sign in with email', '使用電郵登入'], signingIn: ['Finish signing in in your browser, then return to JARVIS.', '請在瀏覽器完成登入，再返回 JARVIS。'], signedInAs: ['Signed in as {email}', '已登入：{email}'], sessionEnded: ['Your session has ended. Please sign in again.', '登入已失效，請重新登入。'],
  planLabel: ['Plan: {plan}', '方案：{plan}'], tierFree: ['Free', '免費版'], tierPro: ['Pro', 'Pro'], tierTeam: ['Team', 'Team'], tierUnknown: ['Unknown (JARVIS could not be reached)', '未知（無法連接 JARVIS）'],
  upgradeOpened: ['Checkout opened in your browser. JARVIS will check your plan after payment.', '已在瀏覽器開啟付款頁面。JARVIS 會在付款後檢查方案。'],
  manageSubscription: ['Manage subscription', '管理訂閱'],
  upgradeToPro: ['Upgrade to Pro', '升級至 Pro'], upgradeOpening: ['Opening checkout…', '正在開啟付款頁面…'],
  proSignInFirst: ['Sign in first, then upgrade here.', '請先登入，然後在此升級。'],
  proAllowanceHint: ['Pro includes HK$50 of JARVIS AI usage every month; Settings > Usage shows what is left this period. Cancel any time with Manage subscription.', 'Pro 每月包含 HK$50 的 JARVIS AI 用量；「設定 > 用量」會顯示本期餘額。可隨時在「管理訂閱」取消。'],
  billingOpened: ['Billing opened in your browser. Return to JARVIS after making changes.', '已在瀏覽器開啟訂閱管理頁面。完成變更後請返回 JARVIS。'],
  billingByok: ['Your own AI provider keys (BYOK) keep working on every plan, billed by your provider. Pro adds HK$50 of JARVIS AI usage each month.', '自備 AI 密鑰（BYOK）在所有方案均可使用，費用由你選用的供應商收取。Pro 另每月包含 HK$50 的 JARVIS AI 用量。'],
  billingBrowserFailed: ['The browser could not be opened. Use the button below to try again.', '未能開啟瀏覽器，請按下方按鈕重試。'], billingBusy: ['Your billing request is still being processed. Please try again shortly.', '訂閱要求仍在處理中，請稍後重試。'],
  paymentChecking: ['Checking your plan for up to two minutes…', '正在檢查方案，最多等候兩分鐘…'], paymentConfirmed: ['Your paid plan is confirmed and up to date.', '已確認付費方案，帳戶資料已更新。'], paymentUnconfirmed: ['Payment has not been confirmed. If you completed payment, choose Refresh shortly. You do not need to pay again.', '尚未確認付款。如已完成付款，請稍後按「重新整理」，無須再次付款。'],
  reopenCheckout: ['Reopen checkout', '重新開啟付款頁面'], reopenBilling: ['Reopen billing', '重新開啟訂閱管理'],
  gateSignInTitle: ['Sign in to start using JARVIS', '登入以開始使用 JARVIS'], gateSignInBody: ['Your account holds your plan. Your mail, notes and settings stay on this Mac.', '帳戶只用作管理你的方案。你的郵件、筆記及設定仍然只儲存在此 Mac。'],
  trialTitle: ['Start your {days}-day free trial', '開始 {days} 日免費試用'], trialTerms: ['Free for {days} days, then {price}. Cancel any time before day {days} and you pay nothing. Stripe asks for a card now so your plan continues without interruption.', '首 {days} 日免費，之後{price}。在第 {days} 日前隨時取消，不會收取任何費用。Stripe 會先登記信用卡，讓方案在試用期後繼續使用而不中斷。'], trialStart: ['Start free trial', '開始免費試用'],
  subscribeTitle: ['Subscribe to JARVIS Pro', '訂閱 JARVIS Pro'], subscribeTerms: ['JARVIS Pro is {price}. Cancel any time from Manage billing.', '收費為{price}，可隨時在「管理訂閱」取消。'], subscribe: ['Subscribe', '訂閱'],
  codeHave: ['I have a code', '我有優惠碼'], codeLabel: ['Code', '優惠碼'], codeApply: ['Apply code', '使用優惠碼'], codeInvalid: ['Code not recognised. Check the spelling, or ask the person who gave it to you.', '無法識別此優惠碼。請檢查拼寫，或向提供優惠碼的人查詢。'],
  gateOfflineTitle: ['Cannot confirm your plan', '未能確認你的方案'], gateOfflineBody: ['JARVIS could not reach its server and has no recent confirmation of your plan. Check your connection and try again.', 'JARVIS 未能連接伺服器，亦沒有近期的方案確認紀錄。請檢查網絡連線後再試。'],
  gateWaitingTitle: ['Finish checkout in your browser', '請在瀏覽器完成付款程序'], gateBack: ['Back', '返回'],
  topUpTerms: ['Or use JARVIS AI, JARVIS\'s own AI service, with no subscription and no API key: top up below. JARVIS stays open while you have top-up credit to spend and nothing owing. Top-up credit is valid for 12 months from purchase.', '或無須訂閱及 API 密鑰，使用 JARVIS 自家的 AI 服務 JARVIS AI：在下方增值即可。只要帳戶仍有可用的增值餘額且沒有欠款，便可繼續使用 JARVIS。增值額度由購買日起計 12 個月內有效。'],
  topUpPack: ['Top up {amount}', '增值 {amount}'], topUpDebt: ['This account has an amount owing. A top-up pays it off first.', '這個帳戶有欠款，增值會先用於償還欠款。'], topUpChecking: ['Checking for your top-up for up to two minutes…', '正在檢查增值是否到帳，最多等候兩分鐘…'],
  // Free test credit is given only when the founder approves a request (POST /me/ai-access-request). No line says when, whether or how much.
  testCreditRequest: ['Request free test credit', '申請免費測試額度'], testCreditSending: ['Sending the request…', '正在送出申請…'],
  testCreditSent: ['Request sent. You can use JARVIS AI once it is approved. You can also top up now.', '已送出申請。獲批後即可使用 JARVIS AI；你亦可以現在增值。'],
  testCreditSentFirstRun: ['Request sent. Once it is approved, choose Use JARVIS AI again. You can top up now, or skip this step and finish setup meanwhile.', '已送出申請。獲批後，請再選擇「使用 JARVIS AI」。你可以現在增值，或先略過此步驟完成其餘設定。'],
  testCreditSentOn: ['Request sent on {date}', '已於 {date} 送出申請'],
  testCreditAlready: ['You already sent a request on {date}. You can use JARVIS AI once it is approved. You can also top up now.', '你已於 {date} 送出申請。獲批後即可使用 JARVIS AI；你亦可以現在增值。'],
  testCreditSignedOut: ['Please sign in to your JARVIS account again, then send the request.', '請重新登入 JARVIS 帳戶，然後再送出申請。'],
  testCreditFailed: ['The request could not be sent. Check the network connection and try again.', '未能送出申請。請檢查網絡連線後再試。'],
  firstRunNoCredit: ['This account has no JARVIS AI credit to use right now. You can request free test credit or top up, or use your own API key below.', '這個帳戶目前沒有可用的 JARVIS AI 額度。你可申請免費測試額度或增值，亦可在下方使用自己的 API 密鑰。'],
  firstRunOwing: ['This account has an amount owing, so JARVIS AI has stopped. A top-up pays it off first, and JARVIS AI can be used again once it is cleared and credit is left. You can also use your own API key below.', '這個帳戶有欠款，JARVIS AI 已停止服務。增值會先用於償還欠款；欠款還清而仍有額度時，即可再使用 JARVIS AI。你亦可在下方使用自己的 API 密鑰。'],
  amountOwing: ['Amount owing: {amount}', '欠款：{amount}'],
  firstRunTopUpReceived: ['Top-up received. Choose Use JARVIS AI to test it again.', '已收到增值。請按「使用 JARVIS AI」再次測試。'],
  planTrialEnds: ['Trial ends {date}', '試用期於 {date} 結束'], planRenews: ['Renews {date}', '將於 {date} 續期'], planEnds: ['Ends {date}', '將於 {date} 結束'],
  googleGmailOff: ['Gmail is not connected. The Assistant’s mail tools and inbox sync stay off until you connect it. Calendar works either way.', '尚未連接 Gmail。連接前，助手的郵件工具及收件匣同步不會啟用；日曆不受影響。'],
  googleGmailOn: ['Gmail is connected. The Assistant can search, read, draft and archive mail in this account. Disconnecting the main account removes this access.', '已連接 Gmail。助手可以搜尋、閱讀、起草及封存此帳戶的郵件。中斷主帳戶連接會一併移除此存取權限。'],
  googleGmailHint: ['Google asks for Gmail access separately. Choose the same Google account as above.', 'Google 會另行要求 Gmail 存取權限。請選擇與上方相同的 Google 帳戶。'],
  googleGmailConnect: ['Connect Gmail', '連接 Gmail'], googleGmailConnecting: ['Connecting Gmail…', '正在連接 Gmail…'],
  googleGmailConnected: ['Gmail connected. The Assistant’s mail tools are on.', '已連接 Gmail，助手郵件工具已啟用。'],
  googleGmailWrongAccount: ['That is not the main Google account, so Gmail was not connected. Choose the account shown above and try again.', '所選帳戶並非主 Google 帳戶，因此未有連接 Gmail。請選擇上方顯示的帳戶後重試。'],
  googleGmailNotGranted: ['Google did not grant Gmail access, so the mail tools stay off. Try again and allow Gmail access on the Google page.', 'Google 未授予 Gmail 存取權限，郵件工具維持停用。請重試，並在 Google 頁面允許 Gmail 存取。'],
  updateDownloading: ['Downloading JARVIS {version}', '正在下載 JARVIS {version}'], updateReady: ['JARVIS {version} is ready', 'JARVIS {version} 已準備好'], restartToUpdate: ['Restart to update', '重新啟動以更新'], restartingUpdate: ['Restarting…', '正在重新啟動…'], updateFailed: ['Update failed', '更新失敗'], updateDownloadFailed: ['Could not download JARVIS {version}. JARVIS will try again the next time it opens.', '未能下載 JARVIS {version}。下次開啟 JARVIS 時會再嘗試。'], updateReopen: ['Quit and reopen JARVIS to finish updating', '請結束並重新開啟 JARVIS 以完成更新'], dismissUpdate: ['Hide until JARVIS next opens', '暫時隱藏，下次開啟 JARVIS 時再提示'],
  openAtLoginTitle: ['Open at login', '登入時開啟'], openAtLoginLabel: ['Open JARVIS when you log in to this Mac', '登入此 Mac 時自動開啟 JARVIS'],
  openAtLoginHint: ['Automations run only while JARVIS is open. With this off, they stop after a restart until you open JARVIS yourself.', '自動排程只會在 JARVIS 開啟期間執行。關閉此選項後，Mac 重新啟動後需自行開啟 JARVIS，排程才會繼續執行。'],
  keepAwakeTitle: ['Keep awake on mains power', '接駁電源時保持喚醒'], keepAwakeLabel: ['Stop this Mac from going to sleep on its own while it is plugged in', '接駁電源期間，防止此 Mac 因閒置而自動進入睡眠'],
  keepAwakeHint: ['Works only while JARVIS is open and the Mac is on mains power; on battery the Mac sleeps as usual. It does not help with the lid closed: a closed MacBook normally goes to sleep, and nothing runs while the Mac is asleep. The display can still turn off.', '只在 JARVIS 開啟而且此 Mac 使用電源時生效；使用電池時，Mac 會如常進入睡眠。合上螢幕後此選項無效：合上的 MacBook 一般會進入睡眠，而睡眠期間不會執行任何工作。顯示器仍可能自動關閉。'],
  keepAwakeActive: ['In effect now: this Mac is on mains power.', '目前生效：此 Mac 正使用電源。'], keepAwakeOnBattery: ['Not in effect now: this Mac is on battery.', '目前未生效：此 Mac 正使用電池。'],
  dailyBriefingHint: ['At this time JARVIS shows a notification and a briefing on the Automation page, from what is saved on this Mac: today’s meetings, tasks and unread mail. An AI summary is added when the network is available. Nothing runs while the Mac is asleep or JARVIS is closed.', '到達設定時間時，JARVIS 會顯示通知，並在工作總覽顯示簡報。內容來自此 Mac 已儲存的資料：當日會議、工作及未讀郵件。網絡可用時會補上 AI 摘要。Mac 睡眠或 JARVIS 未開啟期間不會執行任何工作。'],
  dailyBriefingVoiceHint: ['It is read aloud only when it runs on time, with the Mac awake and the screen unlocked. If the Mac was asleep or JARVIS was closed at that time, the briefing is shown once later the same day and is not read aloud. Once that day is over it is not shown.', '只有準時執行、Mac 未進入睡眠而且螢幕未鎖定時才會朗讀。如當時 Mac 正在睡眠或 JARVIS 未開啟，簡報會在同日稍後顯示一次，不會朗讀；當日過後便不會顯示。'],
  dailyBriefingSpeechOff: ['“Enable text-to-speech” is off in Voice settings, so the briefing is not read aloud.', '「語音」設定中的「啟用文字朗讀」已關閉，因此簡報不會朗讀。'],
  dailyBriefingNext: ['The next briefing comes at the next {time}.', '下一次簡報會在下一個 {time} 顯示。'],
  briefTitle: ['Today’s briefing', '今日簡報'], briefSummaryPending: ['The AI summary will be added when the network is available.', '網絡可用時會補上 AI 摘要。'],
  briefSummaryFailed: ['The AI summary could not be prepared: {reason}', '未能準備 AI 摘要：{reason}'], briefShownLate: ['Shown after its scheduled time, so it was not read aloud.', '顯示時間晚於排程時間，因此沒有朗讀。'],
  // Mail that AI sorting gave up on after its paid tries (src/pages/EmailPage.tsx; store::MAX_PAID_ATTEMPTS).
  mailSortGaveUpOne: ['1 email could not be sorted after {tries} tries.', '有 1 封郵件嘗試整理 {tries} 次仍未成功。'],
  mailSortGaveUp: ['{count} emails could not be sorted after {tries} tries.', '有 {count} 封郵件嘗試整理 {tries} 次仍未成功。'],
  mailSortTryAgain: ['Try again', '再試一次'], mailSortRetrying: ['Retry sorting', '重新嘗試整理'],
  // The consent card (src/components/ConsentCard.tsx). The keys are named by the model registry (providers[].consent_copy_keys).
  consentGeminiBillingBlocked: ['Email, calendar content and voice recordings are not sent to {label} yet. Gemini’s free tier may use what it receives to improve Google’s products; the paid tier does not. Check that billing is set up for your Gemini API key, then confirm.', '電郵、日曆內容及語音錄音暫未傳送至 {label}。Gemini 免費方案可能會以收到的內容改進 Google 的產品，付費方案則不會。請先確認你的 Gemini API 密鑰已設定付費，然後按確認。'],
  consentGeminiBillingConfirm: ['My Gemini API key has billing set up. Send email, calendar content and voice to {label}', '我的 Gemini API 密鑰已設定付費，可傳送電郵、日曆內容及語音至 {label}'],
  consentUnknownTermsBlocked: ['Email and calendar content is not sent to {label} yet. JARVIS cannot vouch for how {label} handles what it receives: it may keep it or use it to train its models. Send it only if you accept that.', '電郵及日曆內容暫未傳送至 {label}。JARVIS 無法確認 {label} 如何處理收到的內容，對方可能會保留內容或用作訓練模型。請在接受這一點後才傳送。'],
  consentUnknownTermsConfirm: ['I accept this. Send email and calendar content to {label}', '我接受，可傳送電郵及日曆內容至 {label}'],
} as const;
export type MessageKey = keyof typeof messages;
export const catalog = {
  en: Object.fromEntries(Object.entries(messages).map(([key, pair]) => [key, pair[0]])) as { [K in MessageKey]: (typeof messages)[K][0] },
  'zh-HK': Object.fromEntries(Object.entries(messages).map(([key, pair]) => [key, pair[1]])) as { [K in MessageKey]: (typeof messages)[K][1] },
};
export function interpolate(template: string, params: Record<string, string | number> = {}): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match);
}
export function suggestedUiLocale(languages: readonly string[]): UiLocale {
  const first = languages[0]?.toLowerCase() ?? '';
  return first === 'zh-hk' || first === 'yue-hk' || first === 'zh-hant-hk' ? 'zh-HK' : 'en';
}
export function normalizeUiLocale(value: unknown, fallback: UiLocale = 'en'): UiLocale {
  return value === 'en' || value === 'zh-HK' ? value : fallback;
}
export function translate(locale: UiLocale, key: MessageKey, params?: Record<string, string | number>): string {
  return interpolate(catalog[locale][key], params);
}
