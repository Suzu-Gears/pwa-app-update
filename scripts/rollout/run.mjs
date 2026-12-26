// 子プロセスの実行。中断と時間切れのときは、孫プロセスまで止める。
import { spawn } from 'node:child_process';
import path from 'node:path';

const running = new Set();
let aborted = false;

function abort() {
  aborted = true;
  for (const child of running) killGroup(child);
}

/** 中断されても、一時フォルダを片付けてから終わる。SIGHUP は SSH が切れたときやターミナルを閉じたときに届く。 */
export function abortOnSignals() {
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, abort);
}

function killGroup(child) {
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    // もう終わっている
  }
}

/** npm run が子に渡す環境変数と PATH を外す。残すと、アプリ側の npm や npx がこちらの設定と道具を使う。 */
export function cleanEnv(env = process.env) {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(npm_|INIT_CWD$|GIT_(DIR|WORK_TREE|INDEX_FILE)$)/i.test(key)));
  cleaned.PATH = (env.PATH ?? '').split(path.delimiter).filter((dir) => !/node_modules/.test(dir)).join(path.delimiter);
  cleaned.GIT_TERMINAL_PROMPT = '0';
  return cleaned;
}

export function run(command, args, { cwd, timeoutMs = 10 * 60_000, onOutput } = {}) {
  return new Promise((resolve, reject) => {
    if (aborted) return reject(new Error('中断しました'));
    const child = spawn(command, args, { cwd, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    running.add(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (text) => {
      stdout += text;
      onOutput?.(text);
    });
    child.stderr.setEncoding('utf8').on('data', (text) => {
      stderr += text;
      onOutput?.(text);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      running.delete(child);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      running.delete(child);
      if (code === 0 && !timedOut) return resolve(stdout);
      const reason = aborted ? '中断しました' : timedOut ? `${timeoutMs / 1000} 秒で終わりませんでした` : `終了コード ${code}`;
      const label = [command, ...args].join(' ').replace(/^sh -c /, '');
      reject(Object.assign(new Error(`${label}: ${reason}`), { output: onOutput ? '' : stdout + stderr, stderr }));
    });
  });
}

/** 出力の前後の空白も残す (ファイルの中身を読むため)。 */
export const gitRaw = (cwd, ...args) => run('git', args, { cwd, timeoutMs: 2 * 60_000 });
export const git = async (cwd, ...args) => (await gitRaw(cwd, ...args)).trim();
