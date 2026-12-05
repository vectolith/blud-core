import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface Skill {
  name: string;
  description: string;
  tools: string[];
  body: string;
  path: string;
}

export interface SkillSummary {
  name: string;
  description: string;
  tools: string[];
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

export function parseSkill(path: string, text: string): Skill {
  const { meta, body } = splitFrontMatter(text);
  const fallbackName = path.split("/").pop()?.replace(/\.md$/, "") ?? "skill";
  const name = meta.name || fallbackName;
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("invalid skill name in " + path + ": " + name);

  const tools = (meta.tools ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter((tool) => tool.length > 0);

  return {
    name,
    description: meta.description ?? "",
    tools,
    body,
    path
  };
}

/** Loads markdown skills with front matter and renders the active ones into a system prompt. */
export class SkillIndex {
  private readonly skills: Map<string, Skill>;

  constructor(skills: Skill[]) {
    this.skills = new Map(skills.map((skill) => [skill.name, skill]));
  }

  static async load(dir: string): Promise<SkillIndex> {
    const entries = await readdir(dir).catch(() => [] as string[]);
    const skills: Skill[] = [];
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".md")) continue;
      const path = join(dir, entry);
      skills.push(parseSkill(path, await readFile(path, "utf8")));
    }
    return new SkillIndex(skills);
  }

  list(): SkillSummary[] {
    return [...this.skills.values()].map((skill) => ({
      name: skill.name,
      description: skill.description,
      tools: skill.tools
    }));
  }

  get(name: string): Skill | undefined {
    return this.skills.get(name);
  }

  /** Catalog for the system prompt: name, purpose, and the tools each skill unlocks. */
  catalog(): string {
    const lines = this.list().map((skill) => {
      const tools = skill.tools.length > 0 ? " Tools: " + skill.tools.join(", ") + "." : "";
      return "- " + skill.name + ": " + skill.description + tools;
    });
    return lines.length > 0 ? lines.join("\n") : "(no skills installed)";
  }

  /** Full instructions for the given skills, used when a channel or job activates them. */
  activation(names: string[]): string {
    const parts: string[] = [];
    for (const name of names) {
      const skill = this.skills.get(name);
      if (skill) parts.push("## Skill: " + skill.name + "\n" + skill.body.trim());
    }
    return parts.join("\n\n");
  }
}
