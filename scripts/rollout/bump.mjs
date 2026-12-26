// package.json と package-lock.json の中の pwa-app-update の版だけを、文字列のまま書き換える。
// npm install に任せると、ほかの依存や改行コード (CRLF のアプリがある) まで変わることがある。

const SPEC = /("pwa-app-update": "github:Suzu-Gears\/pwa-app-update#)(v\d+\.\d+\.\d+)(")/g;
const LOCK_ENTRY =
  /("node_modules\/pwa-app-update": \{\s*"version": ")(\d+\.\d+\.\d+)(",\s*"resolved": "[^"#]*\/pwa-app-update\.git#)([0-9a-f]{40})(")/g;

export const TAG = /^v\d+\.\d+\.\d+$/;

export function compareTags(a, b) {
  const [x, y] = [a, b].map((tag) => tag.slice(1).split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** 指定した箇所がちょうど 1 つのときだけ書き換える。形が変わっていたら、黙って進まずに止まる。 */
function replaceOnce(text, pattern, replacement, what) {
  const count = [...text.matchAll(pattern)].length;
  if (count !== 1) throw new Error(`${what} が 1 つではありません (${count} 個)`);
  return text.replace(pattern, replacement);
}

export function currentTag(packageJson) {
  const found = [...packageJson.matchAll(SPEC)];
  if (found.length !== 1) throw new Error(`package.json の pwa-app-update の指定が 1 つではありません (${found.length} 個)`);
  return found[0][2];
}

export function bump({ packageJson, packageLock }, tag, commit) {
  const spec = (_, before, _old, after) => before + tag + after;
  return {
    packageJson: replaceOnce(packageJson, SPEC, spec, 'package.json の pwa-app-update の指定'),
    packageLock: replaceOnce(
      replaceOnce(packageLock, SPEC, spec, 'package-lock.json の pwa-app-update の指定'),
      LOCK_ENTRY,
      (_, a, _version, b, _commit, c) => a + tag.slice(1) + b + commit + c,
      'package-lock.json の pwa-app-update の版',
    ),
  };
}

/** package-lock.json に写される項目。版のあいだで変わっていたら、4 行の書き換えでは足りない。 */
const COPIED_TO_LOCK = [
  'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'bundleDependencies',
  'engines', 'os', 'cpu', 'bin', 'license', 'deprecated', 'funding',
];

export function changedLockFields(oldPackage, newPackage) {
  return COPIED_TO_LOCK.filter((key) => JSON.stringify(oldPackage[key]) !== JSON.stringify(newPackage[key]));
}
