/**
 * skill-loader.ts — Preload named skills.
 *
 * Roots, in precedence order:
 *   - <cwd>/.pi/skills           (project, Pi's standard)
 *   - <cwd>/.agents/skills       (project, cross-tool Agent Skills spec — https://agentskills.io)
 *   - getAgentDir()/skills       (user, default ~/.pi/agent/skills — Pi's standard)
 *   - ~/.agents/skills           (user, cross-tool Agent Skills spec)
 *   - ~/.pi/skills               (legacy global, pre-Pi)
 *
 * Layout per root:
 *   - <root>/<name>.md            (flat file at the top level)
 *   - <root>/.../<name>/SKILL.md  (directory skill, may be nested — Pi's standard)
 *
 * Recursion skips dotfile entries and node_modules. A directory that itself contains
 * SKILL.md is a skill — we don't descend into it (Pi: skills don't nest).
 *
 * Symlinks are rejected for security (deviation from Pi, which follows them).
 */

import type { Dirent } from "node:fs";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isSymlink, isUnsafeName, safeReadFile } from "./memory.js";

export interface PreloadedSkill {
  name: string;
  content: string;
}

/** Skill-directory name -> SKILL.md paths in BFS traversal order. */
type SkillDirectoryIndex = Map<string, string[]>;

export function preloadSkills(skillNames: string[], cwd: string): PreloadedSkill[] {
  const roots = [
    join(cwd, ".pi", "skills"), // project — Pi standard
    join(cwd, ".agents", "skills"), // project — Agent Skills spec
    join(getAgentDir(), "skills"), // user — Pi standard
    join(homedir(), ".agents", "skills"), // user — Agent Skills spec
    join(homedir(), ".pi", "skills"), // legacy global, pre-Pi
  ];
  const indexes = new Map<string, SkillDirectoryIndex>();
  return skillNames.map((name) => ({ name, content: loadSkillContent(name, roots, indexes) }));
}

function loadSkillContent(name: string, roots: string[], indexes: Map<string, SkillDirectoryIndex>): string {
  if (isUnsafeName(name)) {
    return `(Skill "${name}" skipped: name contains path traversal characters)`;
  }
  for (const root of roots) {
    if (isSymlink(root)) continue; // reject symlinked roots entirely
    const flat = safeReadFile(join(root, `${name}.md`))?.trim();
    if (flat !== undefined) return flat;
    const paths = indexFor(root, indexes).get(name);
    if (paths) {
      for (const skillMd of paths) {
        const content = safeReadFile(skillMd)?.trim();
        if (content !== undefined) return content;
      }
    }
  }
  return `(Skill "${name}" not found in .pi/skills/, .agents/skills/, or global skill locations)`;
}

function indexFor(root: string, indexes: Map<string, SkillDirectoryIndex>): SkillDirectoryIndex {
  let index = indexes.get(root);
  if (!index) {
    index = buildSkillDirectoryIndex(root);
    indexes.set(root, index);
  }
  return index;
}

/** BFS under `root` for skill directories. Pi-conforming filters. */
function buildSkillDirectoryIndex(root: string): SkillDirectoryIndex {
  const index: SkillDirectoryIndex = new Map();
  if (!existsSync(root)) return index;
  const queue: string[] = [root];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) continue;

    let entries: Dirent<string>[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    // Deterministic byte-order traversal — locale-independent.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;

      // Symlinked dirs already filtered by entry.isDirectory() — Dirent uses lstat semantics.
      const path = join(current, entry.name);
      const skillMd = join(path, "SKILL.md");
      if (existsSync(skillMd)) {
        const paths = index.get(entry.name);
        if (paths) paths.push(skillMd);
        else index.set(entry.name, [skillMd]);
        continue; // Pi rule: skills don't nest — don't descend into a skill dir
      }

      queue.push(path);
    }
  }
  return index;
}
