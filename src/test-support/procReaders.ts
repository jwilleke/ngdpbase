import fs from 'node:fs';

/** Is there a /proc to read? Not on macOS. */
export function hasProc(): boolean {
  return fs.existsSync('/proc/self');
}

/** The PDF reader processes of `parent`, found through /proc (Linux). */
export function readerPids(parent: number): number[] {
  const found: number[] = [];
  let names: string[];
  try {
    names = fs.readdirSync('/proc');
  } catch {
    return found;
  }
  for (const pid of names.filter(n => /^\d+$/.test(n))) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) !== parent) continue;
      // Only the readers: the `ps` the memory watch runs when a process has just gone is a child too, and a zombie has no command line.
      if (fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('pdfTextChild')) found.push(Number(pid));
    } catch { /* gone between listing and reading */ }
  }
  return found;
}

/** Is process `pid` still running? A zombie has ended and only waits for its exit to be collected. */
export function isRunning(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch {
    return false;
  }
}
