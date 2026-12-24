//! The mail workspace's sentences in the interface language.
//!
//! Code with the database at hand words a sentence with [`say`]. The rest
//! (the analysis and its checks, the store's validation, which often holds
//! the database lock) writes one fixed Chinese sentence, as it always did,
//! and the command that returns it to the page passes it through
//! [`in_ui_language`]. Those Chinese sentences are also what the setup check
//! reads to name a failure (commands/setup.rs, `probe_error_code`), so they
//! are left as they are and given their English here.
use crate::{ai::bedrock::UiLanguage, db::Database};

/// A sentence for the user, in the interface language Settings saved (see
/// `UiLanguage`). It reads the database: never call it while holding the
/// database lock.
pub(crate) fn say(db: &Database, en: &str, zh: &str) -> String {
    UiLanguage::read(db).pick(en, zh)
}

/// A mail error in the interface language. Only the sentences below are
/// reworded, and only for the English interface; anything else (a failure
/// card, a sentinel such as `WRONG_ACCOUNT`, a sentence [`say`] worded)
/// passes through unchanged. It reads the database: never call it while
/// holding the database lock.
pub(crate) fn in_ui_language(db: &Database, error: String) -> String {
    if UiLanguage::read(db) == UiLanguage::ZhHk {
        return error;
    }
    english(&error).unwrap_or(error)
}

fn english(error: &str) -> Option<String> {
    if let Some((_, en)) = SENTENCES.iter().find(|(zh, _)| *zh == error) {
        return Some(en.to_string());
    }
    if let Some(detail) = error.strip_prefix("本機電郵資料操作失敗：") {
        return Some(format!("The mail data on this Mac could not be read or changed: {detail}"));
    }
    let max = error.strip_prefix("內容不可留空或超過 ")?.strip_suffix(" 字。")?;
    Some(format!("This cannot be left empty or be longer than {max} characters."))
}

/// Each fixed Chinese sentence the mail code writes, with its English.
const SENTENCES: &[(&str, &str)] = &[
    // analysis.rs
    ("未設定 AWS 憑證，無法使用 Bedrock。", "AWS credentials are not set up, so Bedrock cannot be used."),
    ("尚未設定 OpenAI API 密鑰，請在設定中加入後重試。", "No OpenAI API key is set up. Add one in Settings, then try again."),
    ("分析模式無效，只支援本機、Bedrock、OpenAI 或所選 AI。", "The analysis mode is not valid. Only the local model, Bedrock, OpenAI or your chosen AI can be used."),
    ("AI 沒有回覆，請檢查模型設定後重試。", "The AI returned no reply. Check the model settings and try again."),
    ("模型回覆的郵件引用無效或缺漏，請更換模型或重試。", "The model's reply cited the mail incorrectly or not at all. Choose another model or try again."),
    ("模型名稱無效，請在設定選擇有效模型。", "The model name is not valid. Choose a valid model in Settings."),
    ("未能建立本機 AI 連線。", "A connection to the local AI could not be set up."),
    ("未能檢查本機 Ollama 模型，尚未傳送郵件內容。", "The local Ollama model could not be checked. No mail content was sent."),
    ("未能確認 Ollama 模型只在本機運行，尚未傳送郵件內容。", "It could not be confirmed that the Ollama model runs only on this Mac. No mail content was sent."),
    ("Ollama 模型資料格式無效，尚未傳送郵件內容。", "Ollama's model details were not in the expected format. No mail content was sent."),
    ("未能讀取本機模型資料，尚未傳送郵件內容。", "The local model's details could not be read. No mail content was sent."),
    ("未能確認本機模型可處理範圍，尚未傳送郵件內容。", "How much the local model can process could not be confirmed. No mail content was sent."),
    ("本機模型資料格式無效，尚未傳送郵件內容。", "The local model's details were not in the expected format. No mail content was sent."),
    ("所選模型會轉送至 Ollama 雲端，為保障私隱已停止分析。", "The chosen model forwards to Ollama's cloud, so the analysis was stopped to protect your privacy."),
    ("未能連接本機 Ollama，請確認服務已啟動。", "Ollama on this Mac could not be reached. Check that it is running."),
    ("Ollama 分析失敗，請檢查本機模型設定。", "The Ollama analysis failed. Check the local model settings."),
    ("Ollama 回覆格式無效。", "Ollama's reply was not in the expected format."),
    ("本機模型可處理範圍太小或資料不完整，尚未傳送郵件內容。", "The local model can process too little, or its details are incomplete. No mail content was sent."),
    ("此群組資料超出本機模型可處理的範圍，請減少群組郵件、指示或記憶，或自行選用 AWS。", "This group holds more than the local model can process. Reduce the group's mail, instructions or memories, or choose AWS yourself."),
    ("所選模型屬於 Ollama 雲端模型，為保障私隱已停止分析。", "The chosen model is an Ollama cloud model, so the analysis was stopped to protect your privacy."),
    ("所選 Ollama 模型未安裝在本機，尚未傳送郵件內容。", "The chosen Ollama model is not installed on this Mac. No mail content was sent."),
    ("未能確認所選模型是否為本機 GGUF 模型，因此尚未傳送郵件內容。", "It could not be confirmed that the chosen model is a local GGUF model, so no mail content was sent."),
    ("Bedrock 分析失敗，請檢查 AWS 憑證、地區及模型權限。", "The Bedrock analysis failed. Check your AWS credentials, region and model access."),
    // openai.rs
    ("未能建立 OpenAI 連線。", "A connection to OpenAI could not be set up."),
    ("未能連接 OpenAI，請檢查網絡後再試。", "OpenAI could not be reached. Check your network and try again."),
    ("OpenAI 分析失敗，請檢查 API Key、模型權限及帳戶額度，或者稍後重試。", "The OpenAI analysis failed. Check your API key, model access and account credit, or try again later."),
    ("OpenAI 回覆格式無效，請重試。", "OpenAI's reply was not in the expected format. Please try again."),
    ("OpenAI 未能完成分析，請減少資料、換一個模型或者重試。", "OpenAI could not finish the analysis. Reduce the content, choose another model or try again."),
    ("OpenAI 回覆未完成或格式無效，請重試。", "OpenAI's reply was incomplete or not in the expected format. Please try again."),
    ("OpenAI 未能提供這次分析，請調整資料或者重試。", "OpenAI declined this analysis. Change the content or try again."),
    ("OpenAI 回覆包含未支援內容，請重試。", "OpenAI's reply held content JARVIS does not support. Please try again."),
    ("OpenAI 沒有文字回覆，請更換模型或重試。", "OpenAI returned no text. Choose another model or try again."),
    // triage.rs
    ("AI 回覆的格式無效。", "The AI's reply was not in the expected format."),
    // store.rs
    ("找不到指定資料，請重新整理。", "That item was not found. Refresh and try again."),
    ("未知的郵件分類。", "That mail category is not known."),
    ("請選擇 1 至 500 封郵件。", "Select between 1 and 500 messages."),
    ("記憶種類或狀態不正確。", "The memory's kind or status is not valid."),
    ("到期日請使用 YYYY-MM-DD 格式。", "Write the expiry date as YYYY-MM-DD."),
    ("來源郵件必須屬於此群組。", "The source message must belong to this group."),
    ("每組最多儲存 200 條記憶，請先整理。", "A group keeps at most 200 memories. Remove some first."),
    ("請選擇本機、AWS Bedrock、OpenAI 或所選 AI。", "Choose the local model, AWS Bedrock, OpenAI or your chosen AI."),
    ("項目狀態不正確。", "The item's status is not valid."),
    ("提醒時間格式不正確。", "The reminder time is not in the expected format."),
    // db.rs (UNENCRYPTED_SYNC_PAUSED)
    ("此 Mac 上的 JARVIS 資料庫未能加密，郵件及日曆同步已暫停。請重新啟動 JARVIS，並在 macOS 要求存取鑰匙圈時選擇「允許」。", "The JARVIS database on this Mac could not be encrypted, so mail and calendar sync are paused. Restart JARVIS, and choose Allow when macOS asks for access to the Keychain."),
];

#[cfg(test)]
mod tests {
    use super::*;

    fn chinese_interface(db: &Database) {
        db.conn.lock().unwrap().execute("INSERT OR REPLACE INTO user_preferences (key, value) VALUES ('ui_locale', 'zh-HK')", []).unwrap();
    }

    /// The bug: these sentences reached the English interface in Chinese.
    #[test]
    fn a_fixed_mail_sentence_follows_the_interface_language() {
        let db = crate::db::test_database();
        let citation = "模型回覆的郵件引用無效或缺漏，請更換模型或重試。";
        assert_eq!(in_ui_language(&db, citation.into()), "The model's reply cited the mail incorrectly or not at all. Choose another model or try again.");
        assert_eq!(in_ui_language(&db, "內容不可留空或超過 80 字。".into()), "This cannot be left empty or be longer than 80 characters.");
        assert_eq!(in_ui_language(&db, "本機電郵資料操作失敗：database is locked".into()), "The mail data on this Mac could not be read or changed: database is locked");
        // The pause of a database that could not be encrypted, as sync gives it.
        let paused = crate::db::TEST_STORED_UNENCRYPTED.sync_scope(true, crate::db::require_encrypted_for_google_data).unwrap_err();
        assert_eq!(in_ui_language(&db, paused), "The JARVIS database on this Mac could not be encrypted, so mail and calendar sync are paused. Restart JARVIS, and choose Allow when macOS asks for access to the Keychain.");
        // What is not one of these sentences is not touched.
        for other in [crate::auth::google::WRONG_ACCOUNT, crate::plan::PRO_REQUIRED, "settings_changed", "{\"jarvis_ai\":{}}"] {
            assert_eq!(in_ui_language(&db, other.into()), other);
        }
        // The Chinese interface reads what it always read.
        chinese_interface(&db);
        for sentence in [citation, "內容不可留空或超過 80 字。", "本機電郵資料操作失敗：database is locked"] {
            assert_eq!(in_ui_language(&db, sentence.into()), sentence);
        }
        assert_eq!(say(&db, "Sync", "同步"), "同步");
    }

    /// A sentence reworded in the mail code without its row here would go
    /// back to reaching the English interface in Chinese, unnoticed.
    #[test]
    fn every_sentence_here_is_one_the_mail_code_still_writes() {
        let written: String = [include_str!("analysis.rs"), include_str!("openai.rs"), include_str!("triage.rs"), include_str!("store.rs"), include_str!("../db.rs")]
            .iter()
            .map(|source| source.split("\nmod tests {").next().unwrap_or(source))
            .collect();
        for (zh, en) in SENTENCES {
            assert!(written.contains(&format!("\"{zh}\"")), "no longer written by the mail code: {zh}");
            assert!(en.is_ascii() && en.ends_with('.'), "{en}");
            // Written Chinese, and the same provider named on both sides or on neither.
            assert!(!zh.contains(['呢', '嘅', '咗', '喺', '唔', '冇', '佢', '啲']), "{zh}");
            for provider in ["OpenAI", "Ollama", "AWS"] {
                assert_eq!(zh.contains(provider), en.contains(provider), "{zh} / {en}");
            }
        }
        assert!(written.contains("\"本機電郵資料操作失敗：{e}\""));
        assert!(written.contains("\"內容不可留空或超過 {max} 字。\""));
        let mut keys: Vec<&str> = SENTENCES.iter().map(|(zh, _)| *zh).collect();
        keys.sort_unstable();
        keys.dedup();
        assert_eq!(keys.len(), SENTENCES.len(), "one row per sentence");
    }
}
