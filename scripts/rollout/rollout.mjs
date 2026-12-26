// 各アプリの pwa-app-update の番号上げ。準備 (prepare) と push を分け、準備だけでは何も配信されない。
//
// アプリの普段のフォルダには触らない。origin の最新を一時フォルダに取り出して確かめ、
// できたコミットをローカルのブランチ rollout/pwa-app-update-<tag> に置く。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bump, changedLockFields, compareTags, currentTag, TAG } from './bump.mjs';
import { cleanEnv, git, gitRaw, run } from './run.mjs';

const FILES = ['package.json', 'package-lock.json'];

export const rolloutBranch = (tag) => `rollout/pwa-app-update-${tag}`;

/** そのまま一覧に出す、想定内の終わり方。 */
class Stop extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** 公開済みのタグだけを使う。手元だけのタグや、付け替えたタグでは進まない。 */
export async function readRelease(packageDir, tag) {
  if (!TAG.test(tag ?? '')) throw new Error(`タグは v0.1.3 の形で指定してください: ${tag ?? '(なし)'}`);
  await git(packageDir, 'fetch', '--quiet', 'origin', 'tag', tag).catch((error) => {
    throw new Error(`タグ ${tag} を GitHub から取れません。push したか確かめてください\n${error.stderr ?? error.message}`);
  });
  const commit = await git(packageDir, 'rev-parse', `refs/tags/${tag}^{commit}`);
  const manifest = await readManifest(packageDir, tag);
  if (`v${manifest.version}` !== tag) throw new Error(`タグ ${tag} の package.json の版が ${manifest.version} です`);
  return { packageDir, tag, commit, manifest };
}

const readManifest = async (packageDir, tag) => JSON.parse(await gitRaw(packageDir, 'show', `refs/tags/${tag}:package.json`));

const readFiles = async (repo, commit) => ({
  packageJson: await gitRaw(repo, 'show', `${commit}:package.json`),
  packageLock: await gitRaw(repo, 'show', `${commit}:package-lock.json`),
});

const isSame = (a, b) => a.packageJson === b.packageJson && a.packageLock === b.packageLock;

const resolveRef = (repo, ref) => git(repo, 'rev-parse', '--quiet', '--verify', `${ref}^{commit}`).catch(() => null);

/** 使用中 (どこかで checkout されている) なら消さずに false を返す。 */
const deleteBranch = (repo, branch) => git(repo, 'branch', '--quiet', '-D', branch).then(() => true, () => false);

async function fetchBase(app) {
  await git(app.repo, 'fetch', '--quiet', 'origin', `+refs/heads/${app.branch}:refs/remotes/origin/${app.branch}`);
  return git(app.repo, 'rev-parse', `refs/remotes/origin/${app.branch}`);
}

/** コミットが「親から pwa-app-update の番号だけを上げたもの」かを、中身で確かめる。 */
async function isRolloutCommit(repo, commit, release) {
  const parents = (await git(repo, 'rev-list', '--parents', '-n', '1', commit)).split(' ').slice(1);
  if (parents.length !== 1) return false;
  const changed = (await git(repo, 'diff', '--name-only', parents[0], commit)).split('\n').sort();
  if (changed.join() !== [...FILES].sort().join()) return false;
  try {
    return isSame(await readFiles(repo, commit), bump(await readFiles(repo, parents[0]), release.tag, release.commit));
  } catch {
    return false;
  }
}

async function commitMessage(app, release, from, trailers) {
  const log = await git(release.packageDir, 'log', '--reverse', '--no-merges', '--format=- %s', `refs/tags/${from}..refs/tags/${release.tag}`);
  return [app.subject(release.tag), log, trailers.join('\n')].filter(Boolean).join('\n\n');
}

export async function prepare(app, release, { tmpRoot, trailers = [], report = () => {}, saveLog }) {
  let output = '';
  let worktree = null;
  const step = async (label, command) => {
    report(label);
    output += `\n$ ${command}\n`;
    await run('sh', ['-c', command], { cwd: worktree, onOutput: (text) => (output += text) });
  };
  try {
    const base = await fetchBase(app);
    const before = await readFiles(app.repo, base);
    const from = currentTag(before.packageJson);
    const order = compareTags(from, release.tag);
    // 前回の準備は先に消す。残すと、今回の確認に失敗しても --push が前回の分を push してしまう
    const branch = rolloutBranch(release.tag);
    const previous = await resolveRef(app.repo, `refs/heads/${branch}`);
    if (previous && (await isRolloutCommit(app.repo, previous, release))) {
      if (!(await deleteBranch(app.repo, branch))) throw new Stop('failed', `前回のブランチ ${branch} が使用中で消せません`);
    } else if (previous && order !== 0) {
      throw new Stop('failed', `ブランチ ${branch} に、このコマンドが作ったものではないコミットがあります`);
    }
    if (order === 0) return { status: 'done', detail: `origin/${app.branch} はもう ${release.tag} です` };
    if (order > 0) throw new Stop('failed', `origin/${app.branch} の方が新しい ${from} です`);

    const lockFields = changedLockFields(await readManifest(release.packageDir, from), release.manifest);
    if (lockFields.length) {
      throw new Stop('failed', `${from} から ${lockFields.join('・')} が変わっています。このアプリは npm install で上げてください`);
    }

    const after = bump(before, release.tag, release.commit);
    const parent = realpathSync(mkdtempSync(path.join(tmpRoot, 'pwa-rollout-')));
    worktree = path.join(parent, app.dir);
    await git(app.repo, 'worktree', 'add', '--quiet', '--detach', worktree, base);
    writeFileSync(path.join(worktree, 'package.json'), after.packageJson);
    writeFileSync(path.join(worktree, 'package-lock.json'), after.packageLock);

    await step('インストール', app.install ?? 'npm ci --no-audit --no-fund');
    const installed = JSON.parse(readFileSync(path.join(worktree, 'node_modules/pwa-app-update/package.json'), 'utf8')).version;
    if (`v${installed}` !== release.tag) throw new Stop('failed', `インストールされた版が ${installed} です`);
    for (const check of app.checks) await step(check, check);

    const message = await commitMessage(app, release, from, trailers);
    await git(worktree, 'commit', '--quiet', '-m', message, '--only', '--', ...FILES);
    const commit = await git(worktree, 'rev-parse', 'HEAD');
    // 確認の途中やコミットのフックで、4 行のほかが変わっていないか
    if (!(await isRolloutCommit(app.repo, commit, release))) throw new Stop('failed', 'pwa-app-update の番号のほかにも変わっています');
    await git(app.repo, 'branch', '--no-track', branch, commit);
    return { status: 'ready', detail: `${from} → ${release.tag}  ${commit.slice(0, 7)} (${branch})` };
  } catch (error) {
    if (error instanceof Stop) return { status: error.status, detail: error.message };
    output += `\n${error.message}\n${error.output ?? ''}`;
    return { status: 'failed', detail: error.message.split('\n')[0], log: saveLog?.(app, output) };
  } finally {
    if (worktree) removeWorktree(app.repo, worktree);
  }
}

/**
 * 中断のあとでも片付けるので、run を通さず同期で動かす。ほかの worktree の記録には触らない。
 * detached は、片付けの最中の Ctrl-C が git に届かないようにするため。
 */
function removeWorktree(repo, worktree) {
  spawnSync('git', ['worktree', 'remove', '--force', worktree], { cwd: repo, env: cleanEnv(), stdio: 'ignore', detached: true });
  rmSync(path.dirname(worktree), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

export async function push(app, release) {
  try {
    const base = await fetchBase(app);
    const branch = rolloutBranch(release.tag);
    const commit = await resolveRef(app.repo, `refs/heads/${branch}`);
    const isPrepared = commit !== null && (await isRolloutCommit(app.repo, commit, release));
    if (base !== commit && currentTag((await readFiles(app.repo, base)).packageJson) === release.tag) {
      if (isPrepared) await deleteBranch(app.repo, branch);
      return { status: 'done', detail: `origin/${app.branch} はもう ${release.tag} です` };
    }
    if (!commit) throw new Stop('failed', '準備ができていません。先に --push を付けずに動かしてください');
    if (!isPrepared) {
      throw new Stop('failed', `ブランチ ${branch} に、pwa-app-update の番号のほかの変更があります`);
    }
    if (base !== commit) {
      if ((await git(app.repo, 'rev-parse', `${commit}^`)) !== base) {
        throw new Stop('failed', `準備のあとに origin/${app.branch} が進みました。もう一度準備してください`);
      }
      await git(app.repo, 'push', '--quiet', 'origin', `${commit}:refs/heads/${app.branch}`);
    }
    const kept = (await deleteBranch(app.repo, branch)) ? null : `ブランチ ${branch} は使用中なので残しました`;
    return {
      status: 'pushed',
      detail: `origin/${app.branch} に ${commit.slice(0, 7)} を push しました`,
      notes: [app.afterPush, kept].filter(Boolean),
    };
  } catch (error) {
    return { status: 'failed', detail: error instanceof Stop ? error.message : `${error.message}\n${error.stderr ?? ''}`.trim() };
  }
}

/** 決めた数まで同時に進める。結果は元の順番で返す。 */
export async function mapLimit(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
