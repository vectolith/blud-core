import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SkillDefinition } from "./types.js";

export interface MarkdownSkill {
  name: string;
  description: string;
  tools: string[];
  body: string;
  path: string;
  loadWhen: string;
}

function splitFrontMatter(text: string): { meta: Record<string, string>; body: string } {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return { meta: {}, body: normalized };
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return { meta: {}, body: normalized };

  const meta: Record<string, string> = {};
  for (const line of normalized.slice(4, end).split("\n")) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    meta[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return { meta, body: normalized.slice(end + 4).replace(/^\n+/, "") };
}

/** Parse one markdown skill: front matter (name, description, tools, load-when) plus body. */
export function parseSkillMarkdown(path: string, text: string): MarkdownSkill {
  const { meta, body } = splitFrontMatter(text);
  const fallbackName = path.split("/").pop()?.replace(/\.md$/, "") ?? "skill";
  const name = meta.name || fallbackName;
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("invalid skill name in " + path + ": " + name);

  return {
    name,
    description: meta.description ?? "",
    tools: (meta.tools ?? "").split(",").map((t) => t.trim()).filter((t) => t.length > 0),
    body,
    path,
    loadWhen: meta["load-when"] ?? meta.loadWhen ?? "on-request"
  };
}

export async function readSkillDirectory(dir: string): Promise<MarkdownSkill[]> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  const skills: MarkdownSkill[] = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith(".md")) continue;
    const path = join(dir, entry);
    skills.push(parseSkillMarkdown(path, await readFile(path, "utf8")));
  }
  return skills;
}

/**
 * Instruction-only skill: markdown body, no functions. Register alongside
 * code skills when prose is all a skill needs.
 */
export function fromMarkdown(skill: MarkdownSkill): SkillDefinition {
  return {
    name: skill.name,
    description: skill.description,
    instructions: skill.body,
    functions: [],
    loadWhen: skill.loadWhen
  };
}

/** Convenience: read every .md skill in a directory into a registry. */
export async function loadMarkdownSkills(dir: string): Promise<SkillDefinition[]> {
  return (await readSkillDirectory(dir)).map(fromMarkdown);
}
