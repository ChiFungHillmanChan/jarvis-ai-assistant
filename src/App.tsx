import { useState, useEffect, useRef, useCallback, lazy, memo, Suspense } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { MessageSquare, Search, Minimize2, X, Command } from 'lucide-react';
import Sidebar from './components/Sidebar';
import OnboardingWizard from './pages/OnboardingWizard';
import QuickSetup from './pages/QuickSetup';
import WelcomeGuide from './pages/WelcomeGuide';
import UpdateToast from './components/UpdateToast';
import UnencryptedNotice from './components/UnencryptedNotice';
import ProPausedNotice from './components/ProPausedNotice';
import JarvisAiReadyNotice from './components/JarvisAiReadyNotice';
import ToolApproval from './components/ToolApproval';
import ConfirmDialog from './components/ConfirmDialog';
import { reportProblem, SUPPORT_EMAIL } from './lib/reportProblem';
import ErrorBoundary from './components/ErrorBoundary';
import PaywallGate from './components/PaywallGate';
import { checkOnboardingStatus, getOptionalPreference, stopSpeaking, listChatSessions } from './lib/commands';
import { keepsLocaleInUse, readStartupScreen, type StartupScreen } from './lib/onboarding-flow';
import { useVoiceState } from './hooks/useVoiceState';
import ToastContainer, { showToast } from './components/Toast';
import WindowControls from './components/WindowControls';
import { ChatProvider, useChatContext } from './hooks/ChatContext';
import ModelPullToast from './components/ModelPullToast';
import ModelDisabledNotice from './components/ModelDisabledNotice';
import AiNotices from './components/AiNotices';
import { WorkspaceProvider, WorkspaceTabScope, useWorkspace } from './workspace/WorkspaceContext';
import WorkspaceTabs from './workspace/WorkspaceTabs';
import AssistantPanel from './workspace/AssistantPanel';
import AutomationOverview from './workspace/AutomationOverview';
import { useAssistantActivity } from './workspace/useAssistantActivity';
import { shouldFocusResult, viewName, displayTabTitle, type WorkspaceTab, type WorkspaceView } from './workspace/model';
import { resultIdentity, resultTitle, validResult } from './workspace/results';
import './styles/workspace.css';
import { keepUiLocaleInUse, useUiLocale } from './i18n';
import { SettingsProvider, useSettingsDialog } from './settings/SettingsContext';
import SettingsDialog from './settings/SettingsDialog';
const CronDashboard = lazy(() => import('./pages/CronDashboard'));
const EmailPage = lazy(() => import('./pages/EmailPage'));
const CalendarPage = lazy(() => import('./pages/CalendarPage'));
const GitHubPage = lazy(() => import('./pages/GitHubPage'));
const NotionPage = lazy(() => import('./pages/NotionPage'));
const ConnectionsPage = lazy(() => import('./workspace/ConnectionsPage'));
const ResultWorkspace = lazy(() => import('./workspace/ResultWorkspace'));
const HowToPage = lazy(() => import('./pages/HowToPage'));

// Tool pages stay mounted while hidden. AppShell re-renders on every streamed
// chat frame and voice update, so these pages take only stable props.
const ToolPage = memo(function ToolPage({ view, onSetup }: { view: Exclude<WorkspaceView, 'home' | 'chat'>; onSetup: () => void }) {
  switch (view) {
    case 'email': return <EmailPage onSetup={onSetup} />;
    case 'calendar': return <CalendarPage />;
    case 'github': return <GitHubPage />;
    case 'notion': return <NotionPage />;
    case 'cron': return <CronDashboard />;
    case 'connections': return <ConnectionsPage />;
    case 'result': return <ResultWorkspace />;
    case 'howto': return <HowToPage />;
  }
});

function CommandPicker({ onClose }: { onClose: () => void }) {
  const { locale, text } = useUiLocale();
  const { state, dispatch, open, newTask } = useWorkspace();
  const { openSettings } = useSettingsDialog();
  const [query, setQuery] = useState('');
  const [savedTasks, setSavedTasks] = useState<{ id: string; title: string }[]>([]);
  const [historyError, setHistoryError] = useState(false);
  useEffect(() => { void listChatSessions().then(setSavedTasks).catch(() => setHistoryError(true)); }, []);
  const [selected, setSelected] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const restoreFocus = useRef(document.activeElement as HTMLElement | null);
  const choices = [
    { id: 'new', title: text('New task', '新增工作'), hint: '⌘N', action: () => newTask() },
    ...(['home', 'email', 'calendar', 'notion', 'github', 'cron', 'connections', 'howto'] as WorkspaceView[]).map(view => ({ id: view, title: viewName(view, locale), hint: text('Workspace', '工作區'), action: () => open(view) })),
    { id: 'settings', title: text('Settings', '設定'), hint: text('Workspace', '工作區'), action: () => openSettings() },
    { id: 'legacy', title: text('Voice and earlier conversations', '語音及較早對話'), hint: text('History', '紀錄'), action: () => dispatch({ type: 'open' as const, view: 'chat', id: 'task:legacy', sessionId: 'legacy', title: 'Voice and earlier conversations' }) },
    ...savedTasks.filter(t => t.id !== 'legacy' && ![...state.tabs, ...state.history].some(tab => tab.sessionId === t.id && tab.view === 'chat')).map(t => ({ id: `saved:${t.id}`, title: t.title, hint: text('Saved task', '已儲存工作'), action: () => dispatch({ type: 'open' as const, view: 'chat', id: `task:${t.id}`, sessionId: t.id, title: t.title }) })),
    ...[...state.tabs, ...state.history].filter(t => t.view === 'chat' || t.view === 'result').map(t => ({ id: t.id, title: displayTabTitle(t, locale), hint: t.view === 'chat' ? text('Task', '工作') : text('Result', '結果'), action: () => dispatch({ type: 'open' as const, view: t.view, id: t.id, sessionId: t.sessionId, title: t.title }) })),
  ].filter(c => c.title.toLowerCase().includes(query.toLowerCase()));
  useEffect(() => { dialog.current?.showModal(); return () => restoreFocus.current?.focus(); }, []);
  function choose(index: number) { choices[index]?.action(); onClose(); }
  return <dialog className="command-picker" ref={dialog} aria-label={text("Search workspaces and tasks", "搜尋工作區與工作")} onCancel={onClose} onClick={e => { if (e.target === dialog.current) onClose(); }}>
    <div className="command-picker-inner"><div className="command-search"><Search size={19} /><input aria-label={text("Search workspaces and tasks", "搜尋工作區與工作")} placeholder={text("Find a workspace or task…", "搜尋工作區或工作…")} autoFocus value={query} onChange={e => { setQuery(e.target.value); setSelected(0); }} onKeyDown={e => { if (e.nativeEvent.isComposing) return; if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setSelected(v => Math.max(0, Math.min(choices.length - 1, v + (e.key === 'ArrowDown' ? 1 : -1)))); } if (e.key === 'Enter') { e.preventDefault(); choose(selected); } }} /><button className="icon-button" aria-label={text("Close search", "關閉搜尋")} onClick={onClose}><X size={18} /></button></div>
    <div className="command-results">{historyError && <p className="workspace-error">{text("Saved task history could not be loaded.", "未能載入已儲存工作紀錄。")}</p>}{choices.map((choice, i) => <button key={choice.id} className={i === selected ? 'is-selected' : ''} onMouseMove={() => setSelected(i)} onClick={() => choose(i)}><span>{choice.title}</span><small>{choice.hint}</small></button>)}{!choices.length && <p className="workspace-empty">{text("No matching workspaces or tasks.", "找不到符合條件的工作區或工作。")}</p>}</div><footer>{text("↑ ↓ to move · Enter to open · Esc to close", "↑ ↓ 選擇 · Enter 開啟 · Esc 關閉")}</footer></div>
  </dialog>;
}

function AppShell() {
  const { text } = useUiLocale();
  const { open: settingsOpen, setupOpen, openSetupGuide, closeSetupGuide } = useSettingsDialog();
  const { state, ready, saveError, dispatch, writeValue, readValue, open } = useWorkspace();
  const chat = useChatContext();
  const activity = useAssistantActivity();
  const [sidebar, setSidebar] = useState(true);
  const [search, setSearch] = useState(false);
  const [assistant, setAssistant] = useState(false);
  const [wallpaper, setWallpaper] = useState(false);
  const [raised, setRaised] = useState(false);
  const voice = useVoiceState();
  const activeTab = state.tabs.find(t => t.id === state.activeId) || state.tabs[0];
  const stateRef = useRef(state); stateRef.current = state;
  const seenResults = useRef(new Set<string>());
  const focusedRuns = useRef(new Set<string>());
  // Push-to-talk only. Waiting for "Hey Jarvis" is not a recording the user has to finish.
  const listening = voice.state === 'Listening';
  const awaitingWakeWord = voice.state === 'WakeWordListening';
  useEffect(() => { if ((activeTab.view === 'chat' || activeTab.view === 'result') && activeTab.sessionId) chat.selectSession(activeTab.sessionId); }, [activeTab.id, activeTab.view, activeTab.sessionId, chat.selectSession]);
  useEffect(() => { if (voice.error) showToast(voice.error, 'error'); }, [voice.error]);
  const toggleVoice = useCallback(() => {
    if (voice.state === 'Listening') void voice.stopVoice();
    else if (!chat.busy && (voice.state === 'Idle' || voice.state === 'WakeWordListening' || typeof voice.state === 'object' && 'Error' in voice.state)) { chat.selectSession('legacy'); dispatch({ type: 'open', view: 'chat', id: 'task:legacy', sessionId: 'legacy', title: 'Voice and earlier conversations', background: stateRef.current.tabs.find(t => t.id === stateRef.current.activeId)?.view !== 'chat' }); setAssistant(true); void voice.startVoice(); }
  }, [voice.state, voice.startVoice, voice.stopVoice, chat.busy, chat.selectSession, dispatch]);
  useEffect(() => {
    const listener = listen<unknown>('chat-tool-result', ({ payload }) => {
      if (!validResult(payload) || !chat.acceptsRun(payload)) return;
      const key = `${payload.run_id}:${payload.tool_call_id}`;
      if (seenResults.current.has(key)) return;
      seenResults.current.add(key);
      const current = stateRef.current;
      const originId = `task:${payload.session_id}`;
      const currentView = current.tabs.find(t => t.id === current.activeId)?.view || 'home';
      const focus = !focusedRuns.current.has(payload.run_id) && shouldFocusResult(current.activeId, originId, currentView);
      if (focus) focusedRuns.current.add(payload.run_id);
      const matching = [...current.tabs, ...current.history].find(tab => {
        if (tab.view !== 'result') return false;
        const previous = readValue(tab.id, 'toolResult', null);
        return validResult(previous) && resultIdentity(previous) === resultIdentity(payload);
      });
      const id = matching?.id || `result:${crypto.randomUUID()}`;
      writeValue(id, 'toolResult', payload);
      dispatch({ type: 'open', id, view: 'result', title: resultTitle(payload), sessionId: payload.session_id, background: !focus });
      dispatch({ type: 'notice', id: originId });
      if (focus) setAssistant(true);
    });
    return () => { void listener.then(fn => fn()).catch(() => {}); };
  }, [chat.acceptsRun, dispatch, writeValue, readValue]);
  useEffect(() => {
    void invoke<boolean>('get_wallpaper_status').then(setWallpaper).catch(() => {});
    void invoke<boolean>('is_wallpaper_raised').then(setRaised).catch(() => {});
    const listeners = [
      listen<boolean>('wallpaper-status', e => setWallpaper(e.payload)),
      listen<boolean>('wallpaper-raised', e => setRaised(e.payload)),
    ];
    return () => { listeners.forEach(p => { void p.then(fn => fn()).catch(() => {}); }); };
  }, []);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (document.querySelector('dialog[open]')) return;
      const command = e.metaKey || e.ctrlKey;
      if (e.key === 'Escape') { if (activity.state === 'speaking') void stopSpeaking(); else if (assistant) setAssistant(false); else if (wallpaper && raised) void invoke('lower_wallpaper'); return; }
      if (command && e.key.toLowerCase() === 'k') { e.preventDefault(); setSearch(true); }
      else if (command && e.key.toLowerCase() === 'n') { e.preventDefault(); const sessionId = crypto.randomUUID(); dispatch({ type: 'open', view: 'chat', id: `task:${sessionId}`, sessionId, title: 'New task' }); }
      else if (command && e.key.toLowerCase() === 'w') { e.preventDefault(); dispatch({ type: 'close', id: state.activeId }); }
      else if (command && /^[1-9]$/.test(e.key)) { e.preventDefault(); const tab = state.tabs[Number(e.key) - 1]; if (tab) dispatch({ type: 'activate', id: tab.id }); }
      else if (e.ctrlKey && e.key === 'Tab') { e.preventDefault(); const i = state.tabs.findIndex(t => t.id === state.activeId); const next = (i + (e.shiftKey ? -1 : 1) + state.tabs.length) % state.tabs.length; dispatch({ type: 'activate', id: state.tabs[next].id }); }
      else if (command && e.shiftKey && e.key.toLowerCase() === 'j') { e.preventDefault(); toggleVoice(); }
    }
    window.addEventListener('keydown', key); return () => window.removeEventListener('keydown', key);
  }, [state, dispatch, toggleVoice, activity.state, assistant, wallpaper, raised]);
  function render(tab: WorkspaceTab) {
    switch (tab.view) {
      case 'home': return <AutomationOverview activity={activity} onVoice={toggleVoice} listening={listening} voiceState={voice.state} />;
      case 'chat': return chat.sessionId === tab.sessionId ? <AssistantPanel full onVoice={toggleVoice} /> : <div className="workspace-loading">{text("Opening task…", "正在開啟工作…")}</div>;
      default: return <ToolPage view={tab.view} onSetup={openSetupGuide} />;
    }
  }
  if (setupOpen) return <OnboardingWizard onComplete={() => { closeSetupGuide(); dispatch({ type: 'open', view: 'email' }); }} />;
  if (!ready) return <div className="workspace-loading" role="status">{text("Restoring your workspace…", "正在還原工作區…")}</div>;
  return <div className="workspace-app">
    <header className="workspace-titlebar" data-tauri-drag-region><WindowControls /><span data-tauri-drag-region>{text("JARVIS Workspace", "JARVIS 工作區")}</span><div>{wallpaper && raised && <button className="icon-button" aria-label={text("Return to desktop", "返回桌面")} onClick={() => void invoke('lower_wallpaper')}><Minimize2 size={15} /></button>}<button className="icon-button" aria-label={text("Search workspaces", "搜尋工作區")} onClick={() => setSearch(true)}><Search size={16} /></button><button className="workspace-button assistant-toggle" aria-pressed={assistant || activeTab.view === 'chat'} disabled={activeTab.view === 'chat'} onClick={() => { if (!assistant && chat.sessionId === 'legacy') chat.selectSession(crypto.randomUUID()); setAssistant(v => !v); }}><MessageSquare size={15} />{text('Assistant', 'AI 助理')}</button></div></header>
    <div className="workspace-body">{sidebar && <ErrorBoundary scope="part"><Sidebar onSearch={() => setSearch(true)} onCollapse={() => setSidebar(false)} /></ErrorBoundary>}<main className="workspace-main"><ErrorBoundary scope="part"><WorkspaceTabs sidebarVisible={sidebar} onShowSidebar={() => setSidebar(true)} /></ErrorBoundary>{saveError && <p className="workspace-error" role="alert">{saveError}</p>}<div className="workspace-content"><div className="workspace-pages">{state.tabs.map(tab => {
      const active = tab.id === state.activeId;
      // The sphere and task composer exist only in their active view. Tool work stays mounted.
      if ((tab.view === 'home' || tab.view === 'chat') && !active) return null;
      return <section className={`workspace-page view-${tab.view}`} key={tab.id} id={`page-${tab.id}`} role="tabpanel" aria-labelledby={`tab-${tab.id}`} hidden={!active}><WorkspaceTabScope id={tab.id}><ErrorBoundary><Suspense fallback={<div className="workspace-loading">{text("Opening workspace…", "正在開啟工作區…")}</div>}>{render(tab)}</Suspense></ErrorBoundary></WorkspaceTabScope></section>;
    })}</div>{assistant && activeTab.view !== 'chat' && <div className="workspace-assistant-dock"><WorkspaceTabScope key={chat.sessionId} id={`task:${chat.sessionId}`}><ErrorBoundary><AssistantPanel onClose={() => setAssistant(false)} onVoice={toggleVoice} /></ErrorBoundary></WorkspaceTabScope></div>}</div><footer className="workspace-statusbar"><span className={`status-dot ${chat.busy || listening ? 'is-working' : ''}`} /><span>{listening ? text('Listening · Press ⌘⇧J to finish', '聆聽中 · 按 ⌘⇧J 完成') : chat.busy ? (activity.state === 'speaking' ? text('Reading the reply aloud · Press Esc to stop', '正在朗讀回覆 · 按 Esc 停止') : text('Assistant working · You can keep using your tools', 'AI 助理處理中 · 可繼續使用其他工具')) : awaitingWakeWord ? text('Listening for "Hey Jarvis"', '正在等候「Hey Jarvis」') : text('Ready', '就緒')}</span>{chat.busy && <button className="text-button" onClick={() => dispatch({ type: 'open', view: 'chat', id: `task:${chat.runningSessionId}`, sessionId: chat.runningSessionId!, title: 'Assistant' })}>{text("View task", "查看工作")}</button>}<span className="grow" /><button className="text-button" onClick={() => { void reportProblem(text).catch(() => showToast(text(`Could not open your email app. Please write to ${SUPPORT_EMAIL}.`, `未能開啟電郵程式，請電郵至 ${SUPPORT_EMAIL}。`), 'error')); }}>{text('Report a problem', '回報問題')}</button><button className="text-button" onClick={() => open('howto')}>{text('How to use', '使用教學')}</button><button className="text-button" onClick={() => setSearch(true)}><Command size={12} />{text("K Search", "K 搜尋")}</button></footer></main></div>
    {search && <CommandPicker onClose={() => setSearch(false)} />}
    {/* Each notice has its own boundary: one that fails to render takes neither the workspace nor the other notices (the approval card among them) with it. */}
    <ErrorBoundary scope="part"><ToastContainer /></ErrorBoundary><ErrorBoundary scope="part"><ModelPullToast /></ErrorBoundary><ErrorBoundary scope="part"><UpdateToast /></ErrorBoundary><ErrorBoundary scope="part"><UnencryptedNotice /></ErrorBoundary><ErrorBoundary scope="part"><ProPausedNotice /></ErrorBoundary><ErrorBoundary scope="part"><JarvisAiReadyNotice /></ErrorBoundary><ErrorBoundary scope="part"><ToolApproval /></ErrorBoundary><ErrorBoundary scope="part"><ModelDisabledNotice /></ErrorBoundary><ErrorBoundary scope="part"><AiNotices /></ErrorBoundary>
    {/* Only one ConfirmDialog may be mounted at a time (it owns a single module-level slot); the settings dialog mounts its own copy while open. */}
    {!settingsOpen && <ConfirmDialog />}<SettingsDialog />
  </div>;
}
function AppGate() {
  const { text, ready: localeReady, loadError: localeError, retryLoad } = useUiLocale();
  const { open } = useWorkspace();
  const [screen, setScreen] = useState<StartupScreen | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setLoadError(false);
    void readStartupScreen(checkOnboardingStatus, () => getOptionalPreference('onboarding_intro_complete')).then(value => { if (active) setScreen(value); }).catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [attempt]);
  // The backend writes some messages itself and reads the saved language for
  // them; someone who never saved one gets the language on screen saved.
  useEffect(() => {
    if (localeReady && keepsLocaleInUse(screen)) void keepUiLocaleInUse();
  }, [localeReady, screen]);
  if (loadError || localeError) return <div className="setup-screen"><header className="setup-titlebar" data-tauri-drag-region><WindowControls /><span>JARVIS</span></header><main className="setup-content"><p className="setup-error" role="alert">{text('Could not read your startup settings. Retry to continue.', '未能讀取啟動設定，請重試以繼續。')}</p><button onClick={() => { if (localeError) retryLoad(); setAttempt(value => value + 1); }}>{text('Retry', '重試')}</button></main></div>;
  if (!localeReady || screen === null) return <div className="workspace-loading" role="status">{text("Opening JARVIS…", "正在開啟 JARVIS…")}</div>;
  // In a billing build the gate comes before everything else, so no Google
  // connection is made for an account without a plan.
  return <PaywallGate>{
    screen === 'welcome' ? <WelcomeGuide onComplete={setScreen} />
      : screen === 'quick' ? <QuickSetup onDone={() => { setScreen('workspace'); open('calendar'); }} onMailSetup={() => setScreen('setup')} />
      : screen === 'setup' ? <OnboardingWizard onComplete={() => { setScreen('workspace'); open('email'); }} />
      : <SettingsProvider><AppShell /></SettingsProvider>
  }</PaywallGate>;
}

// The boundary in main.tsx stays outside this one, for a failure of this fallback itself.
export default function App() { return <ErrorBoundary scope="window"><WorkspaceProvider><ChatProvider><AppGate /></ChatProvider></WorkspaceProvider></ErrorBoundary>; }
