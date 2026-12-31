/**
 * The names the process environment had before any .env file was read
 * (#3401): Kubernetes Secrets, shell exports, and root .env values a launcher
 * such as server.sh exported. Names only.
 */
let names: ReadonlySet<string> | null = null;

export function setAmbientEnvNames(initial: Iterable<string>): void {
  names = new Set(initial);
}

export function getAmbientEnvNames(): ReadonlySet<string> | null {
  return names;
}
