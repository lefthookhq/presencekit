// Keep this independent of installed dependencies. CI runs it before install.
const reserved = /(?:^|\.)(?:example|test|invalid|localhost|example\.(?:com|net|org))$/i;
const references = new Set(['schema.org', 'www.w3.org', 'presencekit.dev']);
const documentation = new Set(['github.com', 'img.shields.io', 'www.rfc-editor.org', 'scripts.sil.org', 'unpkg.com']);

export function publicContentIssues(path, text) {
  const isDoc = /^(?:docs\/|brand\/|\.changeset\/)|\.md$/i.test(path);
  const issues = [];
  for (const [index, line] of text.split('\n').entries()) {
    const flag = reason => issues.push({ line: index + 1, reason });
    if (/(?:\/Users\/|\/home\/|[A-Z]:[\\/]Users[\\/])[^\s/\\]+[\\/]/i.test(line)) flag('local home path');
    for (const match of line.matchAll(/(?:https?:\/\/(?:[^/\s"'<>@]+@)?|[\w.+-]+@)([\w-]+(?:\.[\w-]+)+)/gi)) {
      const host = match[1].toLowerCase();
      if (reserved.test(host) || /^(?:127\.0\.0\.1|0\.0\.0\.0)$/.test(host)) continue;
      if (path === 'SECURITY.md' && match[0] === 'security' + '@lefthook.com') continue;
      if (path === 'package.json' && host === 'github.com') continue;
      if (path.startsWith('.github/workflows/') && host === 'registry.npmjs.org') continue;
      if (match[0].includes('@')) {
        if (/^\d+(?:\.\d+)+$/.test(host)) continue;
        if (!/^\d+x\.(png|webp|jpg)$/.test(host)) flag('use a fictional contact or account');
      } else if (!references.has(host) && !(isDoc && documentation.has(host))) {
        flag('review external URL or use a reserved example domain');
      }
    }
  }
  return issues;
}
