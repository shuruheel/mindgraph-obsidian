/**
 * Spec D12: a note reached through a symbolic link (a linked folder or a
 * linked file) is never sent. Obsidian lists such notes as if they were in
 * the vault; their real place on disk may be anywhere, including folders the
 * reader never shared. Kept free of Obsidian and Node imports so it can be
 * tested on its own; the caller passes the file system's realpath.
 */

/**
 * A check for vault-relative paths: true when the path does not resolve to the
 * same place under the vault's real folder. Fails closed: a path that cannot be
 * resolved counts as linked.
 */
export function linkCheck(
  base: string,
  realpath: (path: string) => string,
  caseInsensitive: boolean,
): (path: string) => boolean {
  const norm = (p: string) => {
    const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
    return caseInsensitive ? s.toLowerCase() : s;
  };
  let realBase: string | null = null;
  const seen = new Map<string, boolean>();
  return (path) => {
    const known = seen.get(path);
    if (known !== undefined) return known;
    let linked = true;
    try {
      realBase ??= norm(realpath(base));
      linked = norm(realpath(`${base.replace(/[\\/]+$/, "")}/${path}`)) !== `${realBase}/${norm(path)}`;
    } catch {
      linked = true;
    }
    seen.set(path, linked);
    return linked;
  };
}
