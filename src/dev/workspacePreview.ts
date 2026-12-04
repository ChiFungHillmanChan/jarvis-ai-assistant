// Development-only, synthetic data for inspecting the actual app without services.
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { emit } from '@tauri-apps/api/event';
import type { ChatMessage } from '../lib/types';
import { getUiLocale } from '../i18n';
import { version as appVersion } from '../../package.json';
import {
  BRIEF_SUMMARY, JOBS, MAIL, OTHER_ANSWER, SPOKEN_REQUEST, TASKS, briefText, calendarAnswer, cancelAnswer, classify, createAnswer, draftReply,
  eventsOn, inboxAnswer, interpretSchedule, localAt, moveAnswer, pick, runResult, sampleEvents, shiftDay, stamp, type Pair, type SampleEvent,
} from './previewScript';
export function installWorkspacePreview() {
  mockWindows('main');
  const saved = JSON.parse(localStorage.getItem('jarvis-workspace-preview') || '{}') as Record<string, string>;
  const conversations: Record<string, ChatMessage[]> = JSON.parse(localStorage.getItem('jarvis-preview-conversations') || '{}');
  const now = new Date(); const day = now.toISOString().slice(0, 10);
  // Sample text follows the interface language at the moment it is read (src/dev/previewScript.ts).
  const locale = getUiLocale;
  const tr = (pair: Pair) => pick(locale(), pair);
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const mailSettings = { processing_mode: 'local', local_model: 'qwen3:8b', bedrock_model: '', openai_model: '' };
  const accounts = [{ id: 'sample-account', email: 'alex@example.com', connected: true, message_count: 4, last_synced: now.toISOString() as string | null, next_page_token: null, calendar: true, extra: false }];
  const groups = [{ id: 1, name: 'Customer follow-ups', instructions: 'Summarize the decisions and follow-ups.', message_count: 2 }];
  const shift = (days: number) => shiftDay(now, days);
  // Synthetic mail with the triage shape the backend returns (mail/triage.rs).
  const messages = MAIL.map(({ subject, sender, category, summary, importance, attention, dueDays }, index) => ({ id: index + 1, account_id: 'sample-account', account_email: 'alex@example.com', provider_id: `sample${index}`, thread_id: null, subject, sender, snippet: 'Here are the details for our next review. Please check the timeline and proposed next steps.', body: `Hi Alex,\n\nHere are the details for our next review. The proposal is ready for your feedback.\n\nCould we review the timeline on Friday?\n\nThanks,\nSam`, is_read: index > 2, is_inbox: true, received_at: new Date(now.getTime() - index * 5 * 3600_000).toISOString(), attachments: index === 0 ? [{ filename: 'Review timeline.pdf', mime_type: 'application/pdf', size: 184320 }] : index === 1 ? [] : null, next_due: dueDays === null ? null : shift(dueDays), summary_i18n: summary, triage: { category, category_confidence: index === 3 ? 0.42 : 0.86, needs_reply: attention ? 0.9 : 0.05, action_required: attention ? 0.85 : 0.2, has_date: dueDays !== null ? 0.9 : 0.1, importance, sent_by_owner: false, attention, summary: null as string | null, decided_by: 'ai' } }));
  const localMessage = (m: typeof messages[number]) => ({ ...m, triage: { ...m.triage, summary: m.summary_i18n && tr(m.summary_i18n) } });
  let mailItems = MAIL.flatMap(({ subject, sender, dueDays, evidence, followUp }, index) => followUp && evidence ? [{ id: index + 1, message_id: index + 1, kind: followUp.kind, title_i18n: followUp.title, title: '', due_date: dueDays === null ? null : shift(dueDays), due_time: followUp.time, end_time: followUp.end, location: null, evidence, evidence_verified: index !== 2, status: 'open', remind_at: null as string | null, reminded_at: null, calendar_event_id: null as string | null, subject, sender, superseded_by: null as number | null }] : []);
  const localItem = (i: typeof mailItems[number]) => ({ ...i, title: tr(i.title_i18n) });
  let triageEnabled = true;
  const triageStatus = () => ({ enabled: triageEnabled, openai_key: true, chosen_ai: homeNeedsAi ? null : currentAiValue?.label ?? null, untriaged: 3, given_up: 0, attention: messages.filter(m => m.triage.attention).length, open_items: mailItems.filter(i => i.status === 'open').length, categories: ['work', 'jobs', 'finance', 'schedule', 'account', 'personal', 'promotions'].map(c => [c, messages.filter(m => m.triage.category === c).length]) });
  let tasks = TASKS.map(([title, days], index) => ({ id: index + 1, title_i18n: title, deadline: shift(days), priority: 1, status: 'pending', source: 'manual', created_at: null }));
  const localTasks = () => tasks.map(({ title_i18n, ...t }) => ({ ...t, title: tr(title_i18n), description: null }));
  // Events added in this page (New event, or by asking the assistant) keep the title they were given.
  const added: SampleEvent[] = [];
  let lastAdded: SampleEvent | null = null;
  const allEvents = () => [...sampleEvents(now, locale()), ...added];
  const addEvent = (summary: string, start_time: string, end_time: string, description: string | null = null) => {
    const id = 500 + added.length;
    const event: SampleEvent = { id, google_id: `preview-event-${id}`, summary, description, location: null, start_time, end_time, attendees: '', status: 'confirmed', account: null };
    added.push(event); return event;
  };
  const github = [{ id: 1, title: 'Improve onboarding checklist', repo: 'example/workspace', number: 42, state: 'open', item_type: 'issue', url: 'https://github.com/example/workspace/issues/42', updated_at: now.toISOString() }];
  const notes = [{ id: 1, notion_id: '12345678901234567890123456789012ab', title: 'Customer onboarding playbook', url: 'https://www.notion.so/12345678901234567890123456789012ab', parent_type: 'workspace', last_edited: now.toISOString() }];
  // Automations run one of the real job types; the sample ones read in the interface language.
  type Job = { id: number; name: string; schedule: string; action_type: string; status: string; last_run: string | null; next_run: null; description: string; i18n?: { name: Pair; description: Pair } };
  const jobs: Job[] = JOBS.map(({ name, description, ...job }) => ({ ...job, name: name[0], description: description[0], last_run: job.status === 'active' ? day + ' 09:00:00' : null, next_run: null, i18n: { name, description } }));
  const localJob = ({ i18n, ...job }: Job) => i18n ? { ...job, name: tr(i18n.name), description: tr(i18n.description) } : job;
  const runs = [{ id: 1, job_id: 1, started_at: day + ' 09:00:00', finished_at: day + ' 09:00:12', status: 'success', result: runResult('email_sync'), error: null as string | null, trigger: 'scheduled', slot: null }];
  let wakeOn = false;
  // Home (Task 17). Add &home-needs-google or &home-needs-ai to the URL for the setup card.
  const homeFlags = new URLSearchParams(location.search);
  const homeNeedsGoogle = homeFlags.has('home-needs-google'), homeNeedsAi = homeFlags.has('home-needs-ai');
  // Add &first-run to the URL for the quick setup, with no AI chosen yet.
  const firstRun = homeFlags.has('first-run');
  let onboarded = !firstRun;
  // Add &ai=jarvis to start signed in with JARVIS AI already in use (and its sample credit), instead of OpenAI.
  const startWithJarvisAi = homeFlags.get('ai') === 'jarvis';
  // Add &jarvis for the JARVIS AI option, where the sign-in and its test succeed; &jarvis=refused for an
  // account the service refuses, &jarvis=unavailable for one it has nothing for, &jarvis=unfinished for a
  // sign-in the browser never finishes, &jarvis=expired for someone signed in whose session the service no
  // longer accepts. Cancel sign-in ends the wait. No server is asked. &jarvis=credit is someone signed in
  // with sample credit (an allowance partly used, two top-ups, a notice), for Settings, Usage; its top-up
  // buttons open no payment page.
  const jarvisAi = homeFlags.get('jarvis') ?? (startWithJarvisAi ? '' : null);
  let jarvisAiExpired = jarvisAi === 'expired';
  let jarvisAiSignedIn = jarvisAiExpired || jarvisAi === 'credit' || startWithJarvisAi;
  const at = (days: number) => `${shift(days)}T04:00:00.000Z`;
  const jarvisAiCredit = jarvisAi !== 'credit' && !startWithJarvisAi ? null : {
    entitled: true, state: 'complimentary', used_micros: 15_800_000, cap_micros: 20_000_000, paused: false, period_ends_at: at(20),
    balance: { usd_micros: 8_102_564, hkd: '63.20' },
    allowance: { included_usd_micros: 20_000_000, used_usd_micros: 15_800_000, resets_at: at(20), hkd_rate: '7.8000', included_hkd: '156.00', used_hkd: '123.24', remaining_hkd: '32.76' },
    lots: [
      { id: 'sample-lot-1', hkd_paid: '50.00', remaining_usd_micros: 1_692_308, remaining_hkd: '13.20', purchased_at: at(-40), expires_at: at(325), status: 'active' },
      { id: 'sample-lot-2', hkd_paid: '50.00', remaining_usd_micros: 6_410_256, remaining_hkd: '50.00', purchased_at: at(-3), expires_at: at(362), status: 'active' },
    ],
    debt_usd_micros: 0, debt_hkd: '0.00',
    usage_by_feature: { chat: { requests: 12, billed_usd_micros: 13_080, billed_hkd: '0.10' }, mail_sort: { requests: 240, billed_usd_micros: 9_600, billed_hkd: '0.07' }, voice: { requests: 1, billed_usd_micros: 1_090, billed_hkd: '0.01' } },
    notices: [{ kind: 'expiry', at: at(-9), lot_id: 'sample-lot-0', hkd: '4.10', taken_hkd: '0.00', debt_usd_micros: 0, debt_hkd: '0.00' }],
  };
  // Add &plan=free, &plan=pro or &plan=signed-out for an accounts build that sells Pro (v1.0.1): Settings >
  // Account shows the offer or "Manage subscription", and the Pro places (Connections, Automations, Mail,
  // Settings > Connections) show what is kept and paused. A second sample mailbox is added, the one Free
  // does not include. Upgrading "opens" checkout and the plan turns Pro a few seconds later; no payment is made.
  const planFlag = homeFlags.get('plan');
  let planSignedIn = planFlag === 'free' || planFlag === 'pro';
  let planTier = planFlag === 'pro' ? 'pro' : 'free';
  const planStatus = () => ({
    available: true, signed_in: planSignedIn, email: planSignedIn ? 'alex@example.com' : null, tier: planSignedIn ? planTier : null,
    subscription_status: planSignedIn && planTier === 'pro' ? 'active' : null, trial_ends_at: null,
    period_ends_at: planSignedIn && planTier === 'pro' ? at(20) : null, cancel_at_period_end: false, trial_days: 0,
    plan_checked: planSignedIn ? 'live' : 'none', accounts_only: true, jarvis_ai: planSignedIn ? jarvisAiCredit : null,
    plan_access: planSignedIn && planTier === 'pro' ? 'pro' : 'free',
  });
  if (planFlag) accounts.push({ id: 'sample-work', email: 'work@example.com', connected: true, message_count: 0, last_synced: null, next_page_token: null, calendar: true, extra: true });
  // A refused test request as the backend sends it (ai/failure.rs): its sentence in the interface language.
  const jarvisAiRefused = (code: string, en: string, zh: string) => JSON.stringify({ jarvis_ai: { kind: 'failure', failure: { code, provider_reason: null, message: saved.ui_locale === 'zh-HK' ? zh : en } } });
  let endSignIn: (() => void) | null = null;
  // The home page's briefing, as scheduler/scheduled_briefing.rs writes it, from the sample day.
  const homeBrief = () => {
    const today = shift(0), list = localTasks().filter(t => t.status === 'pending');
    const local = briefText(locale(), now, eventsOn(allEvents(), today), list.filter(t => t.deadline < today).map(t => t.title), list.filter(t => t.deadline === today).map(t => t.title), 3);
    return { date: today, shown_at: day + ' 08:30:00', trigger: 'scheduled', local, summary: tr(BRIEF_SUMMARY), summary_pending: false, summary_error: null };
  };
  // Settings > Voice (Task 14). Nothing is spoken or downloaded.
  const voiceSettings: Record<string, unknown> = { enabled: true, tts_voice: 'Samantha', tts_voice_yue: 'Sinji', tts_rate: 200, tts_enabled: true, keep_recordings: true };
  const voiceFields: Record<string, string> = { tts_voice: 'tts_voice', tts_voice_yue: 'tts_voice_yue', tts_enabled: 'tts_enabled', tts_rate: 'tts_rate', keep_voice_recordings: 'keep_recordings' };
  // "Reading the reply aloud": the time a spoken reply would take, with no sound. Esc (stop_speaking) ends it.
  let endSpeech: (() => void) | null = null;
  const speak = async (scope: Record<string, unknown>) => {
    if (!voiceSettings.tts_enabled) return;
    await emit('chat-state', { ...scope, state: 'speaking' });
    await new Promise<void>(done => { const wait = setTimeout(done, 3500); endSpeech = () => { clearTimeout(wait); done(); }; });
    endSpeech = null;
  };
  // An action that waits for the user's click, as src-tauri/src/tool_approval.rs asks for it. No answer in two minutes means no.
  const approvals = new Map<string, (approved: boolean) => void>();
  const askApproval = (tool_name: string, detail: string, session_id: string) => new Promise<boolean>(resolve => {
    const approval_id = crypto.randomUUID();
    const expire = setTimeout(() => { approvals.delete(approval_id); void emit('tool-approval-closed', { approval_id }); resolve(false); }, 120_000);
    approvals.set(approval_id, approved => { clearTimeout(expire); resolve(approved); });
    void emit('tool-approval-request', { approval_id, tool_name, detail, status: null, session_id });
  });
  const saveConversations = () => localStorage.setItem('jarvis-preview-conversations', JSON.stringify(conversations));
  let openAtLogin = false, keepAwake = false;
  let briefing = { enabled: false, time: '08:30', voice: true, speech_enabled: false };
  // Settings > Connections, Privacy and data, Setup guide and About (Task 7). JARVIS AI asks for no consent (registry data_terms "safe").
  let consents = startWithJarvisAi ? [] : [{ provider: 'openai', base_url: '', label: 'OpenAI', terms: 'needs_billing_confirmation', terms_now: 'needs_billing_confirmation', registry_version: 7, consented_at: day + 'T09:00:00Z', holds: true }];
  const integrations: Record<string, { status: string; identity: string | null; method: string | null; message: string | null; oauth_ready?: boolean }> = {
    notion: { status: 'connected', identity: 'Alex workspace', method: 'mcp', message: null },
    github: { status: 'not_connected', identity: null, method: null, message: null, oauth_ready: true },
    obsidian: { status: 'not_connected', identity: null, method: null, message: null },
  };
  const storage = { databaseBytes: 48_200_000, walBytes: 1_200_000, modelsBytes: 148_000_000, cacheBytes: 12_400_000, backupsBytes: 96_000_000, totalBytes: 305_800_000, mailMessageCount: 412, mailBodyBytes: 8_600_000, conversationCount: 37, retentionDays: 90, retentionEnabled: true, dataDir: '/Users/alex/Library/Application Support/jarvis' };
  // Settings > Your AI (Task 10). Sample ids, never a real model id; prices are the registry's.
  const sampleModel = (provider: string, id: string, label: string, input: number, output: number) => ({ provider, id, label, family: false, status: 'active', tools: true, max_output_tokens: null, price: { input_per_million: input, output_per_million: output, cache_read_per_million: 0, cache_write_per_million: 0 } });
  const sampleSetup = (id: string, en: string, model: string, keyPage: string | null) => ({ id, name: { en, 'zh-HK': en }, hint: { en: `Sample ${en} hint.`, 'zh-HK': `${en} 示範說明。` }, key_page: keyPage, model });
  const catalog = {
    defaults: { openai: 'sample-luna', claude: 'sample-haiku', gemini_flash: 'sample-flash', gemini_pro: '', gemini_mail_sort: 'sample-lite', bedrock: '', whisper: 'sample-whisper' },
    cloud: [sampleModel('gemini', 'sample-lite', 'Gemini Flash-Lite (sample)', 0.25, 1.5), sampleModel('gemini', 'sample-flash', 'Gemini Flash (sample)', 0.75, 3.75), sampleModel('gemini', 'sample-smart', 'Gemini Smart (sample)', 1.5, 7.5), sampleModel('gemini', 'sample-pro', 'Gemini Pro (sample)', 2, 12), sampleModel('openai', 'sample-luna', 'GPT Luna (sample)', 0.1, 0.5), sampleModel('claude', 'sample-haiku', 'Claude Haiku (sample)', 0.1, 0.5)],
    local: [], registry: { version: 7, issued_at: day + 'T00:00:00Z', source: 'bundled' }, registry_updates: false, app_version: appVersion,
    presets: [{ id: 'sample_primary', label: { en: 'Gemini (sample preset)', 'zh-HK': 'Gemini（示範預設）' } }, { id: 'sample_local', label: { en: 'Local first (sample preset)', 'zh-HK': '本機優先（示範預設）' } }], default_preset: 'sample_primary',
    setup: [sampleSetup('ollama', 'Ollama', 'required', null), sampleSetup('openai', 'OpenAI', 'optional', 'https://platform.openai.com/api-keys'), sampleSetup('gemini', 'Google Gemini', 'optional', 'https://aistudio.google.com/apikey'), sampleSetup('claude', 'Anthropic Claude', 'optional', 'https://console.anthropic.com/settings/keys'), sampleSetup('kimi', 'Kimi', 'required', null), sampleSetup('qwen', 'Qwen', 'required', null), sampleSetup('openai_compat', 'Other service', 'required', null)],
    compatible: [
      { id: 'kimi', name: 'Kimi', regions: [{ id: 'global', base_url: 'https://api.moonshot.ai/v1', key_page: 'https://platform.moonshot.ai/console/api-keys' }, { id: 'china', base_url: 'https://api.moonshot.cn/v1', key_page: 'https://platform.moonshot.cn/console/api-keys' }], host_suffixes: ['moonshot.ai', 'moonshot.cn'] },
      { id: 'qwen', name: 'Qwen', regions: [{ id: 'global', base_url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', key_page: 'https://www.alibabacloud.com/help/en/model-studio/get-api-key' }], host_suffixes: ['aliyuncs.com'] },
    ],
  };
  // Settings > Advanced (Task 11). Nothing reaches a service; keys are never kept.
  let chain: { position: number; provider_type: string; endpoint_id?: string; model_id?: string; enabled: boolean; base_url?: string | null }[] = [{ position: 0, provider_type: 'openai', enabled: true }, { position: 1, provider_type: 'gemini', model_id: 'sample-flash', enabled: true }];
  let endpoints = [{ id: 'sample-ollama', name: 'Ollama', url: 'http://127.0.0.1:11434', backend_type: 'ollama', use_tls: false, connection_timeout_ms: 5000, keep_alive_minutes: 5, is_active: true, last_health_status: true }];
  const keyStatus: Record<string, boolean> = { gemini: false, claude: true, openai: true };
  let aws: { configured: boolean; region: string | null } = { configured: true, region: 'ap-southeast-1' };
  let currentAiValue: { provider: string; label: string; model: string | null; base_url: string | null } | null = firstRun ? null : startWithJarvisAi ? { provider: 'jarvis_ai', label: 'JARVIS AI', model: null, base_url: null } : { provider: 'openai', label: 'OpenAI', model: null, base_url: null };
  // Settings > Usage (Task 12). Sample figures; add &usage-empty to the URL for the empty state.
  const usageEmpty = new URLSearchParams(location.search).has('usage-empty');
  const featureSplit: [string, number, number][] = [['mail_sort', 0.55, 0.62], ['chat', 0.22, 0.2], ['tools', 0.06, 0.09], ['briefing', 0.1, 0.06], ['mail_analysis', 0.07, 0.03]];
  const usageGroup = (key: string, provider: string | null, requests: number, usd: number, unpriced = 0) => ({ key, provider, requests, input_tokens: requests * 1650, output_tokens: requests * 210, cache_read_tokens: 0, cache_write_tokens: 0, usd_cost: usd, price_unknown_requests: unpriced, speech_characters: 0, from_day: null as string | null });
  const usageTotals = (days: number) => {
    // Newest first, as the backend returns the time grouping; a few days have no usage.
    const list = usageEmpty ? [] : Array.from({ length: days }, (_, i) => ({ i, key: new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10), requests: 18 + (i * 13) % 17, usd: Math.round((0.03 + ((i * 7) % 11) * 0.011) * 10_000) / 10_000 })).filter(d => d.i % 9 !== 4);
    return { list, requests: list.reduce((s, d) => s + d.requests, 0), usd: list.reduce((s, d) => s + d.usd, 0), unpriced: list.length ? 3 : 0 };
  };
  const usageGroups = (days: number, by: string) => {
    const { list, requests, usd, unpriced } = usageTotals(days);
    if (!list.length) return [];
    if (by === 'time') {
      const keyed = new Map<string, { r: number; u: number; x: number }>();
      list.forEach((d, n) => { const k = days > 90 ? d.key.slice(0, 7) : d.key; const m = keyed.get(k) ?? { r: 0, u: 0, x: 0 }; m.r += d.requests + (n ? 0 : unpriced); m.u += d.usd; m.x += n ? 0 : unpriced; keyed.set(k, m); });
      return [...keyed].map(([k, m]) => usageGroup(k, null, m.r, m.u, m.x));
    }
    if (by === 'feature') return [...featureSplit.map(([key, r, u]) => usageGroup(key, null, Math.round(requests * r), usd * u)), usageGroup('other', null, unpriced, 0, unpriced)];
    if (by === 'provider') return [usageGroup('openai', null, requests, usd), usageGroup('unknown', null, unpriced, 0, unpriced)];
    return [usageGroup('sample-luna', 'openai', requests, usd), usageGroup('sample-unpriced', 'compat:Sample service', unpriced, 0, unpriced)];
  };
  mockIPC(async (command, raw) => {
    const args = (raw || {}) as Record<string, any>;
    if (command === 'plugin:app|version') return appVersion;
    if (command.startsWith('plugin:')) return null;
    switch (command) {
      case 'check_onboarding_status': return onboarded;
      case 'mark_onboarding_complete': onboarded = true; return null;
      case 'account_status': if (planFlag) return planStatus(); return { available: false, signed_in: false, email: null, tier: null, subscription_status: null, trial_ends_at: null, period_ends_at: null, cancel_at_period_end: false };
      case 'jarvis_ai_status': return { offered: jarvisAi !== null && !(jarvisAi === 'unavailable' && jarvisAiSignedIn), signed_in: jarvisAiSignedIn, in_use: currentAiValue?.provider === 'jarvis_ai', credit: jarvisAiCredit };
      case 'jarvis_ai_in_build': return jarvisAi !== null;
      case 'jarvis_ai_request_access': return { requested_at: new Date().toISOString() };
      // A top-up "opens" a payment page that is never shown, so the wait line appears; no credit is added.
      case 'payments_start_topup': return { url: 'https://checkout.example/preview', browser_opened: true, session_generation: 1 };
      case 'payments_reopen_url': return { url: args.url, browser_opened: true, session_generation: args.sessionGeneration };
      case 'jarvis_ai_usage': return { items: [
        { request_id: 'sample-request-2', time: at(0), feature: 'chat', model: 'sample-model', input_tokens: 1000, output_tokens: 500, billed_usd_micros: 1_090, billed_hkd: '0.01', status: 'ok', funding_source: 'allowance', allowance_usd_micros: 1_090, topup_usd_micros: 0, debt_usd_micros: 0, estimated: false },
        { request_id: 'sample-request-1', time: at(-1), feature: 'mail_sort', model: 'sample-model', input_tokens: 320, output_tokens: 12, billed_usd_micros: 40, billed_hkd: '0.00', status: 'ok', funding_source: 'topup', allowance_usd_micros: 0, topup_usd_micros: 40, debt_usd_micros: 0, estimated: false },
      ], next_cursor: null };
      case 'jarvis_ai_billing_history': return { items: [
        { kind: 'purchase', at: at(-3), hkd: '50.00', usd_micros: 6_410_256 },
        { kind: 'expiry', at: at(-9), hkd: '4.10', usd_micros: 525_641 },
        { kind: 'purchase', at: at(-40), hkd: '50.00', usd_micros: 6_410_256 },
      ], next_cursor: null };
      case 'account_sign_in':
        // The backend ends a cancelled sign-in and one it gave up waiting for the same way.
        await new Promise<void>((done, cancelled) => { const wait = setTimeout(jarvisAi === 'unfinished' ? () => cancelled('sign_in_cancelled') : done, 2500); endSignIn = () => { clearTimeout(wait); cancelled('sign_in_cancelled'); }; }).finally(() => { endSignIn = null; });
        jarvisAiSignedIn = true;
        if (planFlag) { planSignedIn = true; return planStatus(); }
        return { available: true, signed_in: true, email: 'alex@example.com', tier: 'free', subscription_status: null, trial_ends_at: null, period_ends_at: null, cancel_at_period_end: false, trial_days: 0, plan_checked: 'live', accounts_only: true };
      case 'account_cancel_sign_in': endSignIn?.(); return null;
      case 'account_sign_out': planSignedIn = false; jarvisAiSignedIn = false; return null;
      case 'payments_start_checkout': setTimeout(() => { planTier = 'pro'; }, 3000); return { url: 'https://checkout.example/preview', browser_opened: true, session_generation: 1, session_id: 'preview', already_subscribed: false };
      case 'payments_open_portal': return { url: 'https://billing.example/preview', browser_opened: true, session_generation: 1 };
      case 'pro_paused': return planFlag && planTier !== 'pro' ? { integrations: ['Notion'], automations: 1, mailboxes: 1 } : { integrations: [], automations: 0, mailboxes: 0 };
      case 'get_settings': return { values: { ai_provider: 'gemini_primary', google_email: 'alex@example.com', ...saved, ...(firstRun ? { onboarding_intro_complete: 'true' } : {}) } };
      case 'update_setting': case 'set_user_preference': saved[args.key] = args.value; localStorage.setItem('jarvis-workspace-preview', JSON.stringify(saved)); return null;
      case 'get_user_preference': if (args.key in saved) return saved[args.key]; throw 'db read: Query returned no rows';
      case 'enable_wallpaper': case 'disable_wallpaper': return null;
      case 'get_open_at_login': return openAtLogin;
      case 'set_open_at_login': openAtLogin = args.enabled; return openAtLogin;
      case 'get_keep_awake': return { enabled: keepAwake, active: keepAwake };
      case 'set_keep_awake': keepAwake = args.enabled; return { enabled: keepAwake, active: keepAwake };
      case 'get_daily_briefing_settings': return briefing;
      case 'set_daily_briefing_settings': briefing = { ...briefing, enabled: args.enabled, time: args.time, voice: args.voice }; return briefing;
      case 'get_conversations': return conversations[args.sessionId || 'legacy'] || [];
      case 'list_chat_sessions': return Object.entries(conversations).map(([id, entries]) => ({ id, title: entries[0]?.content.slice(0, 60) || 'Task', updated_at: now.toISOString() }));
      // Scripted answers for the requests the how-to videos type (src/dev/previewScript.ts classify), in the interface language.
      case 'send_message': {
        const { sessionId, runId } = args; const scope = { session_id: sessionId, run_id: runId }; const lang = locale();
        const user: ChatMessage = { id: null, role: 'user', content: args.message, created_at: new Date().toISOString() };
        conversations[sessionId] = [...(conversations[sessionId] || []), user];
        await emit('chat-state', { ...scope, state: 'thinking' });
        await emit('chat-status', { ...scope, phase: 'thinking', status: 'Understanding your request...', detail: null });
        await pause(700);
        const step = async (status: string, detail: string | null = null, ms = 1300) => { await emit('chat-status', { ...scope, phase: 'acting', status: `Running: ${status}`, detail }); await pause(ms); };
        const result = (tool_name: string, target: Record<string, unknown>, value: Record<string, unknown>) => emit('chat-tool-result', { ...scope, tool_call_id: crypto.randomUUID(), tool_name, target, result: value });
        const intent = classify(args.message);
        const latest = () => lastAdded && added.includes(lastAdded) ? lastAdded : added[added.length - 1] ?? null;
        let content: string;
        switch (intent.kind) {
          case 'calendar': {
            const date = shift(intent.day), list = eventsOn(allEvents(), date);
            await step('Checking calendar...', date);
            await result('list_events', { view: 'calendar', accountId: 'legacy-google', dateRange: { from: date, to: date } }, { events: list });
            content = calendarAnswer(lang, now, intent.day, list); break;
          }
          case 'inbox': {
            await step('Checking your inbox...');
            content = inboxAnswer(lang, messages.filter(m => m.triage.attention).map(m => ({ sender: m.sender, subject: m.subject, summary: m.summary_i18n && tr(m.summary_i18n) }))); break;
          }
          case 'draft': {
            const draft = draftReply(lang, intent);
            await step('Searching emails...', intent.subject); await step('Reading email...'); await step('Drafting email...', draft.subject, 1600);
            await result('draft_email', { view: 'email', store: 'legacy', accountId: 'legacy-google', draftId: `preview-draft-${crypto.randomUUID()}` }, { to: intent.senderAddress, subject: draft.subject, body: draft.body, state: 'saved_to_gmail' });
            content = draft.answer; break;
          }
          case 'create': {
            const title = tr(intent.title);
            await step('Creating event...', title);
            const event = lastAdded = addEvent(title, localAt(now, intent.day, intent.hour, intent.minute), localAt(now, intent.day, intent.hour + 1, intent.minute));
            await result('create_event', { view: 'calendar', accountId: 'legacy-google', eventId: event.google_id }, { title, start: event.start_time, end: event.end_time, state: 'created' });
            content = createAnswer(lang, now, event); break;
          }
          case 'move': {
            const event = latest();
            if (event) {
              await step('Updating event...');
              const start = new Date(event.start_time), length = new Date(event.end_time).getTime() - start.getTime();
              start.setHours(intent.hour, intent.minute, 0, 0);
              event.start_time = start.toISOString(); event.end_time = new Date(start.getTime() + length).toISOString();
              await result('update_event', { view: 'calendar', accountId: 'legacy-google', eventId: event.google_id }, { state: 'updated' });
            }
            content = moveAnswer(lang, now, event); break;
          }
          case 'cancel': {
            const event = latest(); let approved = false;
            if (event) {
              await step('Deleting event...', null, 500);
              approved = await askApproval('delete_event', `“${event.summary}” ${stamp(event.start_time)}`, sessionId);
              if (approved) { added.splice(added.indexOf(event), 1); lastAdded = null; await pause(800); }
            }
            content = cancelAnswer(lang, now, event, approved); break;
          }
          default: content = tr(OTHER_ANSWER);
        }
        for (let i = 0; i < content.length; i += 6) { await emit('chat-token', { ...scope, token: content.slice(i, i + 6), done: false }); await pause(25); }
        await emit('chat-token', { ...scope, token: '', done: true });
        await speak(scope);
        await emit('chat-state', { ...scope, state: 'idle' });
        const answer: ChatMessage = { id: null, role: 'assistant', content, created_at: new Date().toISOString() };
        conversations[sessionId].push(answer); saveConversations(); return answer;
      }
      case 'resolve_tool_approval': { const answer = approvals.get(args.approvalId); if (!answer) throw 'This request has expired. Ask JARVIS again.'; approvals.delete(args.approvalId); answer(args.approved); return null; }
      case 'get_voice_state': return wakeOn ? 'WakeWordListening' : 'Idle';
      // Push to talk with no microphone: Listening, then Processing, a fixed spoken request and its answer, then Idle.
      case 'start_listening': void emit('voice-state', 'Listening'); return '';
      case 'stop_listening': {
        await emit('voice-state', 'Processing');
        await pause(1200);
        const lang = locale(), request = tr(SPOKEN_REQUEST), list = eventsOn(allEvents(), shift(0));
        const spoken: ChatMessage = { id: null, role: 'user', content: request, created_at: new Date().toISOString() };
        await emit('chat-new-message', { role: 'user', content: request, id: null, has_recording: false });
        await emit('chat-state', { state: 'thinking' });
        await pause(1500);
        const content = calendarAnswer(lang, now, 0, list).split('\n\n')[0];
        await emit('chat-new-message', { role: 'assistant', content });
        if (voiceSettings.tts_enabled) { await emit('voice-state', 'Speaking'); await speak({}); }
        await emit('chat-state', { state: 'idle' });
        await emit('voice-state', wakeOn ? 'WakeWordListening' : 'Idle');
        conversations.legacy = [...(conversations.legacy || []), spoken, { id: null, role: 'assistant', content, created_at: new Date().toISOString() }]; saveConversations();
        return content;
      }
      case 'clear_conversations': delete conversations[args.sessionId]; saveConversations(); return null;
      case 'get_wallpaper_status': case 'is_wallpaper_raised': return false;
      case 'get_tasks': return localTasks();
      case 'update_task': tasks = tasks.map(t => t.id === args.id ? { ...t, status: args.status } : t); return null;
      case 'get_emails': case 'mail_list_memories': return [];
      case 'get_events': return allEvents();
      // Today only, as calendar.rs todays_events_query: the home page's Today column and Your day.
      case 'get_todays_events': return eventsOn(allEvents(), shift(0));
      case 'get_daily_briefing': return homeBrief();
      case 'sync_calendar': await pause(900); return `Synced ${allEvents().length} events`;
      case 'create_event': { addEvent(args.summary, args.start, args.end, args.description ?? null); return 'preview-event | created'; }
      case 'get_github_items': return github;
      case 'get_notion_pages': return notes;
      // The sample automations are the user's own, so Pro (scheduler::jobs::needs_pro).
      case 'get_cron_jobs': return jobs.map(job => ({ ...localJob(job), needs_pro: true }));
      case 'get_cron_runs': return runs.filter(r => r.job_id === args.jobId).reverse();
      case 'get_upcoming_runs': return [day + 'T09:00:00Z'];
      case 'preview_custom_cron': await pause(900); return interpretSchedule(locale(), args.description);
      case 'create_reviewed_cron': { const j: Job = { id: jobs.length + 1, ...args.interpretation, status: 'active', last_run: null, next_run: null }; jobs.push(j); return j; }
      case 'set_cron_job_status': { const j = jobs.find(v => v.id === args.jobId); if (!j) throw 'Sample routine not found'; j.status = args.status; return j.status; }
      case 'toggle_cron_job': { const j = jobs.find(v => v.id === args.id); if (!j) throw 'Sample routine not found'; j.status = j.status === 'active' ? 'paused' : 'active'; return j.status; }
      // Run now: a successful run with the result the scheduler writes for that job type.
      case 'run_cron_job_now': {
        const j = jobs.find(v => v.id === args.jobId); if (!j) throw 'Automation not found';
        const stampNow = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${d.toTimeString().slice(0, 8)}`;
        const started = new Date();
        j.last_run = stampNow(started);
        runs.push({ id: runs.length + 1, job_id: j.id, started_at: j.last_run, finished_at: stampNow(new Date(started.getTime() + 2000)), status: 'success', result: runResult(j.action_type), error: null, trigger: 'manual', slot: null });
        return null;
      }
      case 'mail_workspace': return { accounts, groups, settings: mailSettings, triage: triageStatus() };
      case 'mail_list_messages': { const filtered = messages.filter(m => (!args.query || m.subject.toLowerCase().includes(args.query.toLowerCase())) && (!args.groupId || m.id <= 2) && (!args.view || (args.view === 'attention' ? m.triage.attention : args.view === 'untriaged' ? false : m.triage.category === args.view))); return { messages: filtered.map(localMessage), total: args.query ? null : filtered.length, has_more: false }; }
      case 'mail_set_attention': { const m = messages.find(v => v.id === args.messageId); if (m) m.triage.attention = args.attention; return null; }
      case 'mail_list_items': return mailItems.filter(i => (args.messageId ? i.message_id === args.messageId : i.status === 'open')).map(localItem);
      case 'mail_update_item': { mailItems = mailItems.map(i => i.id === args.itemId ? { ...i, status: args.status, remind_at: args.remindAt ?? null } : i); const item = mailItems.find(i => i.id === args.itemId); return item && localItem(item); }
      case 'mail_item_to_calendar': { mailItems = mailItems.map(i => i.id === args.itemId ? { ...i, calendar_event_id: 'preview' } : i); const item = mailItems.find(i => i.id === args.itemId); return item && localItem(item); }
      case 'mail_triage_run': return { triaged: 3, summarized: 2, items: 1, failed: 0, remaining: 0, luna_input_tokens: 6800, luna_output_tokens: 300, cost_usd: 0.0006, price_unknown: false, warning: null };
      case 'mail_get_message': { const m = messages.find(v => v.id === args.messageId); return m && localMessage(m); }
      case 'mail_analyze_group': return { text: 'Two customer conversations need follow-up.\n\n- Confirm the project review date.\n- Send feedback on the proposal.', mode: 'local', model: 'Preview only', source_ids: [1, 2], omitted_messages: 0 };
      case 'get_api_key_status': return { ...keyStatus };
      case 'set_api_key': keyStatus[args.provider] = !args.remove; return null;
      case 'update_provider_chain': chain = args.chain; return null;
      case 'set_aws_credentials': aws = { configured: true, region: args.region }; return null;
      case 'clear_aws_credentials': throw 'Preview: the sample AWS key is not removed.';
      case 'list_bedrock_models': return { source: 'fallback', region: aws.region, reason: 'no_credentials', missing_permissions: [], default_model: { id: 'sample-bedrock', name: 'Sample Bedrock model' }, models: [] };
      case 'mail_save_settings': Object.assign(mailSettings, args.input); return null;
      case 'mail_set_auto_triage': triageEnabled = args.enabled; return null;
      case 'mail_retry_failed_triage': return 0;
      case 'add_local_endpoint': { const ep = { ...endpoints[0], id: `sample-${endpoints.length + 1}`, name: args.name, url: args.url, backend_type: args.backendType ?? 'generic', last_health_status: false }; endpoints = [...endpoints, ep]; return ep; }
      case 'remove_local_endpoint': endpoints = endpoints.filter(e => e.id !== args.id); return null;
      case 'test_endpoint_connection': return { reachable: true, model_count: 1, latency_ms: 42 };
      case 'list_endpoint_models': return [{ id: 'sample-local', endpoint_id: args.endpointId, context_length: 8192, supports_tools: 'native' }];
      case 'check_system_compatibility': return { os: 'macos', arch: 'aarch64', total_ram_gb: 16, available_ram_gb: 9, gpu: { has_metal: true, has_cuda: false, cuda_version: null }, ollama: {}, vllm: {}, recommended_max_params: '8B' };
      case 'check_backend_prerequisites': return args.backendType === 'ollama' ? [{ name: 'Ollama installed', description: '', passed: true, required: true }, { name: 'Ollama running', description: '', passed: false, required: true, fix_command: 'ollama serve' }] : [{ name: 'Server reachable', description: '', passed: false, required: true, fix_label: 'Start the server, then check again.' }];
      case 'get_recommended_models': return [{ id: 'sample-local', name: 'Sample local model', param_size: '8B', download_size_gb: 5.2, min_ram_gb: 16, tool_capable: true, description: 'A sample model for the preview.', already_pulled: true }, { id: 'sample-local-small', name: 'Sample small model', param_size: '3B', download_size_gb: 2, min_ram_gb: 8, tool_capable: false, description: 'A smaller sample.', already_pulled: false }];
      case 'pull_model': throw 'Preview: models are not downloaded.';
      case 'cancel_model_pull': return null;
      case 'google_status': return true;
      case 'get_google_account': return 'alex@example.com';
      case 'get_aws_credentials_status': return { ...aws };
      case 'list_local_endpoints': return endpoints;
      case 'get_provider_chain': return chain;
      case 'list_tts_voices': return [
        { name: 'Daniel (English (UK))', locale: 'en_GB' }, { name: 'Eddy (English (US))', locale: 'en_US' }, { name: 'Karen', locale: 'en_AU' },
        { name: 'Samantha (English (US))', locale: 'en_US' }, { name: 'Samantha (English (US))', locale: 'en_US' }, { name: 'Bad News', locale: 'en_US' },
        { name: 'Sinji (Chinese (Hong Kong))', locale: 'zh_HK' }, { name: 'Tingting', locale: 'zh_CN' },
      ];
      case 'preview_tts_voice': return null;
      case 'get_wake_word_status': return { enabled: wakeOn, running: wakeOn, model_downloaded: true, voice_state: wakeOn ? 'WakeWordListening' : 'Idle' };
      case 'enable_wake_word': case 'disable_wake_word': wakeOn = command === 'enable_wake_word'; void emit('voice-state', wakeOn ? 'WakeWordListening' : 'Idle'); return null;
      case 'get_voice_settings': return { ...voiceSettings };
      case 'set_voice_setting': { const field = voiceFields[args.key]; if (field) voiceSettings[field] = field === 'tts_enabled' || field === 'keep_recordings' ? args.value === 'true' : field === 'tts_rate' ? Number(args.value) : args.value; return null; }
      case 'cloud_speech': return null;
      case 'download_model': throw 'Preview: the speech model is not downloaded.';
      case 'get_preference': return '';
      case 'is_model_downloaded': return true;
      case 'stop_speaking': endSpeech?.(); void emit('chat-state', { state: 'idle' }); return null;
      case 'google_accounts': return { main: { state: homeNeedsGoogle ? 'not_connected' : 'connected', name: 'Alex Chan', email: 'alex@example.com', gmail: !homeNeedsGoogle, calendar: !homeNeedsGoogle }, others: accounts.filter(a => a.extra) };
      case 'current_ai': return homeNeedsAi ? null : currentAiValue;
      // Nothing is sent or saved: the preview answers as if the test passed and keeps no key.
      case 'choose_ai': { const c = args.choice;
        if (c.provider === 'jarvis_ai') {
          if (jarvisAiExpired) { jarvisAiExpired = false; jarvisAiSignedIn = false; throw jarvisAiRefused('signed_out', 'Sign in to your JARVIS account to use JARVIS AI: open Settings, Your AI.', '請先登入 JARVIS 帳戶，才可使用 JARVIS AI：請開啟「設定」的「你的 AI」。'); }
          if (jarvisAi === 'refused') throw jarvisAiRefused('not_entitled', 'No JARVIS AI credit is available for this account right now. Try again later, or use your own API key: open Settings, Your AI.', '這個帳戶目前沒有可用的 JARVIS AI 額度。請稍後再試，或改用自己的 API 密鑰：請開啟「設定」的「你的 AI」。');
          currentAiValue = { provider: 'jarvis_ai', label: 'JARVIS AI', model: null, base_url: null }; return currentAiValue;
        }
        const label = c.provider === 'compatible' ? 'Sample service' : c.provider === 'ollama' ? 'Ollama' : c.provider === 'gemini' ? 'Gemini' : c.provider === 'claude' ? 'Claude' : 'OpenAI'; currentAiValue = { provider: c.provider, label, model: c.model ?? null, base_url: c.baseUrl ?? null }; return currentAiValue; }
      case 'list_ai_models': return ['sample-chat', 'sample-chat-long'];
      case 'ai_consent_needed': case 'ai_google_content_note': return null;
      case 'probe_local_setup': return { os: 'macos', arch: 'aarch64', macosVersion: '15.2', totalRamGb: 16, availableDiskGb: 120, ollamaInstalled: false, ollamaRunning: false, recommendedTag: 'sample-local', downloadUrl: 'https://ollama.com/download/mac', installedModels: [] };
      case 'list_ai_consents': return consents;
      case 'revoke_ai_consent': consents = consents.filter(c => c.provider !== args.provider); void emit('ai-consent-changed'); return null;
      case 'notion_connection_status': case 'github_connection_status': case 'obsidian_connection_status': return integrations[command.split('_')[0]];
      case 'notion_disconnect': case 'github_disconnect': case 'obsidian_disconnect': Object.assign(integrations[command.split('_')[0]], { status: 'not_connected', identity: null, method: null }); return null;
      // Advanced > Integrations: the preview keeps no token, it only shows the method as saved.
      // A blank Notion token or Obsidian key removes it, as the backend does; GitHub rejects a blank token.
      case 'save_notion_token': case 'save_github_token': case 'save_obsidian_key': {
        const service = command.split('_')[1], value = String(args.token ?? args.key ?? '').trim();
        if (!value && service === 'github') throw '請輸入有效的 GitHub 存取權杖。';
        Object.assign(integrations[service], value ? { status: 'configured', identity: null, method: service === 'obsidian' ? 'rest' : 'token', message: null } : { status: 'not_connected', identity: null, method: null, message: null });
        return null;
      }
      case 'github_set_client_id': integrations.github.oauth_ready = true; return null;
      case 'get_storage_usage': return { ...storage };
      case 'set_retention_policy': storage.retentionDays = args.days; storage.retentionEnabled = args.enabled; return null;
      case 'run_storage_sweep': return { mailBodiesCleared: 0, conversationsDeleted: 0, emailsDeleted: 0, usageRowsRolledUp: 0, briefingsDeleted: 0 };
      case 'purge_storage': throw 'Preview: nothing is deleted from sample data.';
      case 'delete_all_data': throw 'Preview: nothing is deleted from sample data.';
      case 'get_cost_stats': {
        const { list, requests, usd, unpriced } = usageTotals(args.days);
        const top = list.slice(0, 3).map((d, i) => ({ ts: Math.floor(now.getTime() / 1000) - d.i * 86_400, provider: 'openai', model_id: 'sample-luna', workload: 'chat', feature: 'tools', input_tokens: 42_000 - i * 9_000, output_tokens: 1_800, cache_read_tokens: 0, cache_write_tokens: 0, usd_cost: 0.0052 - i * 0.001, price_unknown: false, latency_ms: 2_400 }));
        return { days: args.days, total_requests: requests + unpriced, total_usd: usd, avg_usd_per_request: requests ? usd / requests : 0, local_requests: 0, local_share_pct: 0, price_unknown_requests: unpriced, per_request_days: 30, expensive_days: 30, top_expensive: top };
      }
      case 'get_blended_cost': { const { list, usd, unpriced } = usageTotals(args.days); return { total_usd: usd, active_days: list.length, usd_per_active_day: list.length ? usd / list.length : 0, price_unknown_requests: unpriced }; }
      case 'get_usage_groups': return usageGroups(args.days, args.groupBy);
      case 'ai_models': return catalog;
      default: throw new Error(`Preview: ${command} is not connected to a service.`);
    }
  }, { shouldMockEvents: true });
  document.title = 'JARVIS — workspace preview (sample data)';
  const banner = document.createElement('div'); banner.textContent = 'Preview · Sample data';
  banner.style.cssText = 'position:fixed;bottom:4px;left:14px;z-index:250;font:10px system-ui;color:#9bb1c7;pointer-events:none';
  document.body.append(banner);
}
