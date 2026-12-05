/**
 * @blud/skills - skill registry.
 *
 * A skill is instructions plus typed functions. Routing sees only
 * { name, description, loadWhen }: that is all the model needs to decide
 * which skill fits. The instructions and the function definitions are only
 * materialised by loadSkills(), and only the loaded functions are handed to
 * the sandbox - never the whole catalog.
 *
 * This package depends on nothing else in the workspace, so @blud/core can
 * depend on it without creating a cycle.
 */
export * from "./markdown.js";
import { loadMarkdownSkills } from "./markdown.js";
import type { LoadedSkill, SkillCallContext, SkillDefinition, SkillSummary } from "./types.js";
export * from "./types.js";

export class SkillError extends Error {}

export class SkillRegistry {
  private readonly skills = new Map<string, SkillDefinition>();

  constructor(definitions: SkillDefinition[] = []) {
    for (const definition of definitions) this.register(definition);
  }

  register(definition: SkillDefinition): this {
    if (!/^[a-z0-9-]+$/.test(definition.name)) {
      throw new SkillError("invalid skill name: " + definition.name);
    }
    if (this.skills.has(definition.name)) {
      throw new SkillError("duplicate skill: " + definition.name);
    }
    for (const fn of definition.functions) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(fn.name)) {
        throw new SkillError("invalid function name: " + fn.name + " in skill " + definition.name);
      }
    }
    this.skills.set(definition.name, definition);
    return this;
  }

  /** Registry from a directory of markdown skills, plus any code skills. */
  static async fromDirectory(dir: string, extra: SkillDefinition[] = []): Promise<SkillRegistry> {
    const registry = new SkillRegistry();
    for (const definition of await loadMarkdownSkills(dir)) registry.register(definition);
    for (const definition of extra) registry.register(definition);
    return registry;
  }

  /** Routing view: name, description and loadWhen only. */
  listSkills(): SkillSummary[] {
    return [...this.skills.values()]
      .map((s) => ({ name: s.name, description: s.description, loadWhen: s.loadWhen }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Everything for the named skills, in the order asked for. Unknown names are skipped. */
  loadSkills(names: string[]): LoadedSkill[] {
    const loaded: LoadedSkill[] = [];
    for (const name of names) {
      const skill = this.skills.get(name);
      if (!skill) continue;
      loaded.push({ name: skill.name, instructions: skill.instructions, functions: skill.functions });
    }
    return loaded;
  }

  get(name: string): SkillDefinition | undefined {
    return this.skills.get(name);
  }

  names(): string[] {
    return [...this.skills.keys()].sort();
  }

  /** Skills marked "always" are loaded without being named. */
  alwaysLoaded(): string[] {
    return [...this.skills.values()].filter((s) => s.loadWhen === "always").map((s) => s.name);
  }

  /** System-prompt catalog: one line per skill, no instructions. */
  catalog(): string {
    const rows = this.listSkills().map((s) => {
      const hint = s.loadWhen === "on-request" ? "" : " (load: " + s.loadWhen + ")";
      return "- " + s.name + ": " + s.description + hint;
    });
    return rows.length > 0 ? rows.join("\n") : "(no skills installed)";
  }

  /** Instructions for the named skills, rendered into the system prompt. */
  activation(names: string[]): string {
    return this.loadSkills(names)
      .map((s) => "## Skill: " + s.name + "\n" + s.instructions.trim())
      .join("\n\n");
  }

  /**
   * The globals a sandbox gets for these skills: a plain object of
   * name -> async function. Only the named skills' functions appear.
   */
  sandboxGlobals(names: string[], ctx: SkillCallContext): Record<string, (args: Record<string, unknown>) => Promise<unknown>> {
    const globals: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {};
    for (const skill of this.loadSkills(names)) {
      for (const fn of skill.functions) {
        if (globals[fn.name]) throw new SkillError("duplicate function across skills: " + fn.name);
        globals[fn.name] = (args) => fn.handler(args ?? {}, ctx);
      }
    }
    return globals;
  }

  /** JSON-tool fallback: the loaded functions as tool specs for small models. */
  toolSpecs(names: string[]): Array<{ name: string; description: string; parameters: Record<string, unknown> }> {
    return this.loadSkills(names).flatMap((skill) =>
      skill.functions.map((fn) => ({ name: fn.name, description: fn.description, parameters: fn.schema }))
    );
  }
}
