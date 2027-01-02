/**
 * ページ側 (client.ts)・Service Worker の部品 (sw-runtime.ts)・Vite プラグイン (vite.ts) が
 * 共有する設定と判定。パスはすべて配信の起点 (base / SW のスコープ) からの相対パスで、
 * 先頭の "/" を付けない ("assets/index-abc.js"、入口は "")。
 */
/** 更新処理がネットワークから取り直すときに付けるクエリ。SW はこれを素通しする */
export const UPDATE_QUERY_PARAM = 'app-update';
/**
 * 「キャッシュを削除」を SW に頼むメッセージ。SW はすぐ { type: 'accepted' } を返し、
 * 入口とアプリシェルを取り直してキャッシュを入れ替えたら { type: 'done', ok: true }、取れなければ何も消さず ok: false を返す
 */
export const CLEAR_CACHES_MESSAGE = 'pwa-app-update:clear-caches';
/** 更新判定に使うので、キャッシュもマニフェストへの掲載もしないファイル */
export const BUILD_INFO_FILES = ['version.json', 'cache-manifest.json', 'sw.js'];
/** 同じバージョンへの更新を再び検知したら「反映失敗」とみなす時間 */
export const ATTEMPT_TTL_MS = 10 * 60 * 1000;
export const attemptKey = (appId) => `${appId}.app-update-attempt.v1`;
export const matchesRule = (path, rule) => !!rule &&
    ((rule.paths?.includes(path) ?? false) || (rule.prefixes?.some((prefix) => path.startsWith(prefix)) ?? false));
/** 入口 (スコープ直下・index.html) か */
export const isEntryPath = (path) => path === '' || path === 'index.html';
export const isPassthroughPath = (path, config) => BUILD_INFO_FILES.includes(path) || matchesRule(path, config.passthrough);
/** アプリシェルに当たるか (入口は別扱いなので含めない) */
export const isShellPath = (path, config) => !isEntryPath(path) &&
    !isPassthroughPath(path, config) &&
    matchesRule(path, config.shell ?? { prefixes: [''] });
export const isKeepAssetPath = (path, config) => !isPassthroughPath(path, config) && !isShellPath(path, config) && matchesRule(path, config.keepAssets);
/** ハッシュ付きのファイル (同じ名前なら中身も同じとみなせる) か */
export const isHashedPath = (path, config) => path.startsWith(`${config.assetsDir ?? 'assets'}/`);
/** cache-manifest.json を読む。旧形式 (files が文字列の配列) も受ける */
export function normalizeCacheManifest(raw) {
    if (!raw || typeof raw !== 'object')
        return null;
    const source = raw;
    if (source.version === undefined || !Array.isArray(source.files))
        return null;
    const files = [];
    for (const value of source.files) {
        if (typeof value === 'string' && value) {
            files.push({ path: value, size: 0 });
        }
        else if (value && typeof value === 'object') {
            const { path, size } = value;
            const n = Number(size);
            if (typeof path === 'string' && path)
                files.push({ path, size: Number.isFinite(n) && n > 0 ? n : 0 });
        }
    }
    return {
        version: String(source.version),
        totalSize: files.reduce((sum, f) => sum + f.size, 0),
        files,
    };
}
/** index.html が読み込む assetsDir 以下のファイルを、マニフェストのパス形式で返す */
export function listReferencedAssetPaths(html, base, assetsDir = 'assets') {
    const origin = 'https://app.invalid';
    const baseUrl = new URL(base, origin);
    const assetsPrefix = `${baseUrl.pathname}${assetsDir}/`;
    const paths = [];
    for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
        try {
            const url = new URL(match[1], baseUrl);
            if (url.origin === origin && url.pathname.startsWith(assetsPrefix)) {
                paths.push(url.pathname.slice(baseUrl.pathname.length));
            }
        }
        catch {
            // URL として読めない属性は無視する
        }
    }
    return paths;
}
/** 試行記録 (localStorage の値) から、同じバージョンへ直近に試した段を読む。stage の無い旧形式は reset 済みとみなす */
export function parseRecentAttempt(raw, version, now) {
    if (!raw)
        return null;
    try {
        const attempt = JSON.parse(raw);
        if (String(attempt.version) !== version || typeof attempt.at !== 'number' || now - attempt.at >= ATTEMPT_TTL_MS) {
            return null;
        }
        return attempt.stage === 'swap' || attempt.stage === 'reload' ? attempt.stage : 'reset';
    }
    catch {
        return null;
    }
}
/** 次に試す段。null はもう試せる手段が無い */
export function nextStage(previous, controlled) {
    if (previous === 'reset')
        return null;
    if (previous !== null)
        return 'reset';
    return controlled ? 'swap' : 'reload';
}
// --- 版の表示 -----------------------------------------------------------------
/** ビルド識別子 (Date.now() の文字列) を「2026/09/26 18:02」の形にする。数値でなければ null */
export function formatBuildStamp(stamp) {
    const ms = Number(stamp);
    if (!/^\d+$/.test(stamp) || !Number.isFinite(ms) || ms <= 0)
        return null;
    const d = new Date(ms);
    const pad = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** 「1.0.0 (2026/09/26 18:02 ビルド)」 */
export function formatVersionLabel(appVersion, buildStamp) {
    const builtAt = formatBuildStamp(buildStamp);
    const version = appVersion || '不明';
    return builtAt ? `${version} (${builtAt} ビルド)` : version;
}
