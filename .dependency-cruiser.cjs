/**
 * Dependency direction, enforced rather than promised.
 *
 * Allowed, in one direction only:
 *   transport        (types only)
 *   computer, skills
 *   core   -> computer, skills
 *   runtime -> core, skills, computer, transport, transports
 *
 * A transport adapter may not import the agent loop. If it needs something
 * from the runtime, the runtime has to pass it in.
 */
module.exports = {
  forbidden: [
    {
      name: "transports-may-not-import-core",
      severity: "error",
      comment:
        "A transport adapter depends on the shared Transport type and nothing else. " +
        "Wiring belongs in @blud/runtime, so core must never appear in an adapter's imports.",
      from: { path: "^packages/transports/" },
      to: { path: "^packages/(core|skills|runtime)/" }
    },
    {
      name: "transport-types-stay-types",
      severity: "error",
      comment: "@blud/transport is the shared surface; it depends on nothing in the workspace.",
      from: { path: "^packages/transport/" },
      to: { path: "^packages/(core|skills|computer|transports|runtime)/" }
    },
    {
      name: "computer-may-not-import-core",
      severity: "error",
      comment: "The sandbox has its own process, its own allowlist and no knowledge of the agent loop.",
      from: { path: "^packages/computer/" },
      to: { path: "^packages/(core|skills|transports|runtime)/" }
    },
    {
      name: "skills-may-not-import-core",
      severity: "error",
      comment: "Skill registry is a leaf: instructions and functions, no agent loop.",
      from: { path: "^packages/skills/" },
      to: { path: "^packages/(core|transports|runtime)/" }
    },
    {
      name: "core-may-not-import-transports",
      severity: "error",
      comment: "Core knows a message and a reply, not a platform. Runtime wires transports to core.",
      from: { path: "^packages/core/" },
      to: { path: "^packages/(transport|transports)/" }
    },
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true }
    }
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(/dist/|node_modules)" },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: { exportsFields: ["exports"], conditionNames: ["import", "require", "node", "default"] },
    reporterOptions: { text: { highlightFocused: true } }
  }
};
