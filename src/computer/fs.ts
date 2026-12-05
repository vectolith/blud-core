import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";

export class PathGuardError extends Error {}

/** Resolve a user-supplied relative path, refusing anything that escapes root. */
export function resolveWithin(root: string, requested: string): string {
  if (requested.length === 0) return root;
  if (isAbsolute(requested)) throw new PathGuardError("absolute paths are not allowed: " + requested);
  if (requested.includes("\0")) throw new PathGuardError("nul byte in path");

  const base = resolve(root);
  const target = resolve(base, normalize(requested));
  if (target !== base && !target.startsWith(base + sep)) {
    throw new PathGuardError("path escapes the workspace: " + requested);
  }
  return target;
}

export interface FileEntry {
  path: string;
  type: "file" | "dir" | "other";
  size: number;
}

export async function listDir(root: string, requested: string): Promise<FileEntry[]> {
  const target = resolveWithin(root, requested);
  const entries = await readdir(target, { withFileTypes: true });
  const out: FileEntry[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(target, entry.name);
    const info = await stat(full).catch(() => undefined);
    out.push({
      path: entry.name + (entry.isDirectory() ? "/" : ""),
      type: entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other",
      size: info?.size ?? 0
    });
  }
  return out;
}

export async function readTextFile(root: string, requested: string, maxBytes: number): Promise<{ path: string; content: string; truncated: boolean; bytes: number }> {
  const target = resolveWithin(root, requested);
  const info = await stat(target);
  if (!info.isFile()) throw new PathGuardError("not a regular file: " + requested);
  const buffer = await readFile(target);
  const truncated = buffer.length > maxBytes;
  const slice = truncated ? buffer.subarray(0, maxBytes) : buffer;
  return { path: requested, content: slice.toString("utf8"), truncated, bytes: buffer.length };
}

export async function writeTextFile(root: string, requested: string, content: string): Promise<{ path: string; bytes: number }> {
  const target = resolveWithin(root, requested);
  await mkdir(dirname(target), { recursive: true });
  const buffer = Buffer.from(content, "utf8");
  await writeFile(target, buffer);
  return { path: requested, bytes: buffer.length };
}
