import { join, sep } from "node:path";

const within = (path: string, root: string): boolean => path === root || path.startsWith(root === sep ? sep : root + sep);
export const pathsOverlap = (a: string, b: string): boolean => within(a, b) || within(b, a);

export function protectedReleasePath(path: string, home: string): boolean {
  return within(home, path) || [".ssh", ".codex", ".config", ".colima"].some(directory =>
    pathsOverlap(path, join(home, directory)));
}
