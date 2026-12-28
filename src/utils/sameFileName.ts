/**
 * Whether two file names read as one to a person writing `[Policy.pdf]`
 * (#3246): the same in Unicode NFC, any case. `findByName` stays case-exact;
 * this is the rule for refusing a name a place already holds.
 */
export function sameFileName(a: string, b: string): boolean {
  return foldFileName(a) === foldFileName(b);
}

function foldFileName(name: string): string {
  return name.normalize('NFC').toLowerCase().normalize('NFC');
}

/**
 * A place already holds a file of this name (#3246). The message says only
 * that the name is taken, never what the held file is: a caller may not be
 * allowed to read the place, and a sealed vault names its files nowhere else.
 */
export class FileNameTaken extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileNameTaken';
  }
}
