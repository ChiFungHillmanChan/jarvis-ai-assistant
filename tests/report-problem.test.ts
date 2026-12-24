import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// reportProblem.ts imports the Tauri API, which node cannot load, so the email
// it writes is checked in the source.

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const report = () => source('../src/lib/reportProblem.ts');

test('Report a problem says where the diagnostic log is, in both languages', () => {
  const code = report();
  const path = code.match(/export const LOG_FILE = '([^']+)';/)?.[1];
  assert.equal(path, '~/Library/Logs/com.jarvis.app/jarvis.log');

  // The same file the app writes (src-tauri/src/diagnostics.rs).
  const identifier = JSON.parse(source('../src-tauri/tauri.conf.json')).identifier as string;
  const rust = source('../src-tauri/src/diagnostics.rs');
  assert.ok(rust.includes(`const LOG_FOLDER: &str = "Library/Logs/${identifier}";`));
  assert.ok(rust.includes('const FILE_NAME: &str = "jarvis.log";'));
  assert.equal(path, `~/Library/Logs/${identifier}/jarvis.log`);

  const body = code.slice(code.indexOf('const body = text('), code.indexOf('await openUrl('));
  assert.equal(body.split('${LOG_FILE}').length - 1, 2, 'once in each language');
  assert.match(body, /JARVIS keeps a diagnostic log on this Mac and never sends it\. To include it, attach the file yourself/);
  assert.match(body, /JARVIS 會在此 Mac 上保存診斷紀錄，不會自行傳送。如想提供，請自行附上檔案/);
});

test('Report a problem attaches nothing by itself', () => {
  const code = report();
  // A mailto link carries a subject and a body. The log is not read here, and
  // no file can travel in the link.
  assert.ok(code.includes('await openUrl(`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`);'));
  assert.ok(!/attach(ment)?=|readFile|readTextFile|invoke\(/.test(code));
});
