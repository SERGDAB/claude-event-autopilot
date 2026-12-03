// Installs the Autopilot Claude Code skill and (optionally) merges the allow rule into
// <project>/.claude/settings.json. Called by cli/autopilot.ts, which prints the result.
//
// Verified against docs (2026-11-30):
// - Skills: personal skills live at ~/.claude/skills/<skill-name>/SKILL.md
//   (https://code.claude.com/docs/en/skills).
// - Permissions: "The `:*` suffix is an equivalent way to write a trailing wildcard, so
//   `Bash(ls:*)` matches the same commands as `Bash(ls *)`" (https://code.claude.com/docs/en/permissions).
//   So `Bash(autopilot:*)` is valid and matches `autopilot` and `autopilot <anything>`.
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOW_RULE = 'Bash(autopilot:*)';

function skillSource(): string {
  // Works from cli/install-skill.ts (tsx) and from dist/<file>.js if skill/ sits next to dist/.
  return fileURLToPath(new URL('../skill/SKILL.md', import.meta.url));
}

export async function installSkill(opts: { merge?: boolean; projectDir?: string }):
  Promise<{ skillPath: string; settingsSnippet: object; merged: boolean }> {
  const skillPath = join(homedir(), '.claude', 'skills', 'autopilot', 'SKILL.md');
  await mkdir(dirname(skillPath), { recursive: true });
  await copyFile(skillSource(), skillPath);

  const settingsSnippet = { permissions: { allow: [ALLOW_RULE] } };
  if (!opts.merge) return { skillPath, settingsSnippet, merged: false };

  const settingsPath = join(resolve(opts.projectDir ?? process.cwd()), '.claude', 'settings.json');
  let settings: Record<string, unknown> = {};
  try {
    const raw = await readFile(settingsPath, 'utf8');
    if (raw.trim()) settings = JSON.parse(raw);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      // Refuse to overwrite a file we cannot parse.
      throw new Error(`Cannot merge into ${settingsPath}: ${err?.message ?? err}`);
    }
  }
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
    throw new Error(`Cannot merge into ${settingsPath}: not a JSON object`);
  }

  const permissions = (typeof settings.permissions === 'object' && settings.permissions !== null
    ? settings.permissions : {}) as Record<string, unknown>;
  const allow = Array.isArray(permissions.allow) ? [...permissions.allow] : [];
  if (!allow.includes(ALLOW_RULE)) allow.push(ALLOW_RULE);
  settings.permissions = { ...permissions, allow };

  await mkdir(dirname(settingsPath), { recursive: true });
  const tmp = `${settingsPath}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  await rename(tmp, settingsPath);
  return { skillPath, settingsSnippet, merged: true };
}
