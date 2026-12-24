//! The user's click before JARVIS changes something on their behalf.
//!
//! Email text reaches the model in every conversation (subjects in the
//! background context, bodies through the email tools), so a crafted email can
//! ask it to archive mail, delete events or plant a memory. Tools that change
//! the user's data therefore wait for the user to allow that one action. No
//! answer within two minutes, no window, or no app at all (tests, scheduled
//! jobs) means the action does not happen.

use serde_json::json;
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tokio::sync::oneshot;

/// Tools that change the user's data and so need a click first.
pub const NEEDS_APPROVAL: &[&str] = &["remember", "archive_email", "delete_event", "update_follow_up"];

/// Tools that reach other people -- Notion workspace members, the collaborators
/// on a private repo, the attendees of an existing event -- or delete memory.
/// They run without a click when the user asks for them, but once the turn has
/// read text a stranger wrote, that text can ask for exactly these calls, so
/// they wait for the user too. `create_event` (the user's own calendar, no
/// attendees) and `draft_email` (the user sends the draft by hand) stay off:
/// asking before every one would tax the commonest requests for no protection.
/// `open_file` and `open_app` hand a model-chosen path or name to macOS `open`,
/// which runs a .command or .app already on disk, so they wait as well.
pub const NEEDS_APPROVAL_AFTER_UNTRUSTED_READ: &[&str] =
    &["update_event", "create_notion_page", "create_github_issue", "forget", "open_file", "open_app"];

const WAIT: Duration = Duration::from_secs(120);

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Called once at startup so requests can reach the window from any caller,
/// including voice commands, which run outside a chat session.
pub fn init(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

#[cfg(test)]
tokio::task_local! {
    /// Tests answer for the user inside one task, without a window.
    pub static TEST_ANSWER: bool;
}

fn pending() -> MutexGuard<'static, HashMap<String, oneshot::Sender<bool>>> {
    static PENDING: OnceLock<Mutex<HashMap<String, oneshot::Sender<bool>>>> = OnceLock::new();
    PENDING
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A request for as long as its turn waits for the answer. A turn the user
/// stops is dropped mid-wait (commands::chat::cancel_chat): the request then
/// comes off the record and off the screen here. Without this its card
/// stayed up, and a click on it did nothing.
struct Waiting<'a, R: tauri::Runtime> {
    app: &'a tauri::AppHandle<R>,
    id: &'a str,
}

impl<R: tauri::Runtime> Drop for Waiting<'_, R> {
    fn drop(&mut self) {
        if pending().remove(self.id).is_some() {
            let _ = tauri::Emitter::emit(self.app, "tool-approval-closed", json!({ "approval_id": self.id }));
        }
    }
}

/// How a request came back. The action happens only when it was `Allowed`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    Allowed,
    /// The user refused this action.
    Refused,
    /// Nobody answered: the time ran out, or no window could show the card.
    Unanswered,
}

/// The answer that arrives within `wait`.
async fn answer_within(wait: Duration, receiver: oneshot::Receiver<bool>) -> Answer {
    match tokio::time::timeout(wait, receiver).await {
        Ok(Ok(true)) => Answer::Allowed,
        Ok(Ok(false)) => Answer::Refused,
        Ok(Err(_)) | Err(_) => Answer::Unanswered,
    }
}

/// Ask the user to allow one action. `Allowed` only on an explicit Allow.
pub async fn confirm(tool: &str, detail: String, status: Option<&str>) -> Answer {
    #[cfg(test)]
    if let Ok(allowed) = TEST_ANSWER.try_with(|answer| *answer) {
        return if allowed { Answer::Allowed } else { Answer::Refused };
    }
    let Some(app) = APP.get() else { return Answer::Unanswered };
    let id = uuid::Uuid::new_v4().to_string();
    let (sender, receiver) = oneshot::channel();
    pending().insert(id.clone(), sender);
    let _waiting = Waiting { app, id: &id };
    let request = json!({
        "approval_id": id,
        "tool_name": tool,
        "detail": detail,
        "status": status,
        "session_id": crate::chat_session::CONTEXT.try_with(|c| c.session_id.clone()).ok(),
    });
    if tauri::Emitter::emit(app, "tool-approval-request", request).is_err() {
        pending().remove(&id);
        return Answer::Unanswered;
    }
    let answer = answer_within(WAIT, receiver).await;
    if pending().remove(&id).is_some() {
        // Timed out: take the request off the screen.
        let _ = tauri::Emitter::emit(app, "tool-approval-closed", json!({ "approval_id": id }));
    }
    answer
}

/// The user's answer from the approval card.
#[tauri::command]
pub fn resolve_tool_approval(approval_id: String, approved: bool) -> Result<(), String> {
    let sender = pending()
        .remove(&approval_id)
        .ok_or("This request has expired. Ask JARVIS again.")?;
    let _ = sender.send(approved);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn without_a_window_nothing_is_approved() {
        // No app handle in unit tests, as for a scheduled job with no window.
        assert_eq!(confirm("archive_email", "a message".into(), None).await, Answer::Unanswered);
    }

    /// A refusal is for that one action; a card nobody answered also ends the
    /// other cards of its round (ai::tools), so the two come back apart.
    #[tokio::test]
    async fn a_refusal_is_told_from_a_card_nobody_answered() {
        for (clicked, answer) in [(true, Answer::Allowed), (false, Answer::Refused)] {
            let (sender, receiver) = oneshot::channel();
            sender.send(clicked).unwrap();
            assert_eq!(answer_within(Duration::from_secs(5), receiver).await, answer);
        }
        let (_nobody_clicks, receiver) = oneshot::channel();
        assert_eq!(answer_within(Duration::from_millis(20), receiver).await, Answer::Unanswered);
    }

    /// A turn the user stops (commands::chat::cancel_chat) is dropped while
    /// it waits here. Its request then comes off the record and off the
    /// screen, as after a timeout: a card left behind would take a click
    /// that does nothing.
    #[test]
    fn a_request_whose_turn_was_dropped_comes_off_the_record_and_the_screen() {
        use tauri::Listener;
        let app = tauri::test::mock_app();
        let closed = std::sync::Arc::new(Mutex::new(Vec::new()));
        let seen = closed.clone();
        app.listen("tool-approval-closed", move |event| seen.lock().unwrap().push(event.payload().to_string()));

        let (sender, _receiver) = oneshot::channel();
        pending().insert("req-dropped".into(), sender);
        drop(Waiting { app: app.handle(), id: "req-dropped" });
        assert!(resolve_tool_approval("req-dropped".into(), true).is_err(), "nothing is left to answer");
        assert_eq!(*closed.lock().unwrap(), vec![r#"{"approval_id":"req-dropped"}"#.to_string()]);

        // One the user answered is already off both: nothing more is sent.
        let (sender, _receiver) = oneshot::channel();
        pending().insert("req-answered".into(), sender);
        let waiting = Waiting { app: app.handle(), id: "req-answered" };
        resolve_tool_approval("req-answered".into(), false).unwrap();
        drop(waiting);
        assert_eq!(closed.lock().unwrap().len(), 1);
    }

    #[test]
    fn an_answer_reaches_the_waiting_request_once() {
        let (sender, mut receiver) = oneshot::channel();
        pending().insert("req-1".into(), sender);
        resolve_tool_approval("req-1".into(), true).unwrap();
        assert_eq!(receiver.try_recv(), Ok(true));
        assert!(resolve_tool_approval("req-1".into(), true).is_err(), "a second answer is refused");
    }
}
