/** The folder the checked-in tar 7 fixtures were made from (#2632): `site.tar` holds it as is, `addon.tgz` under `package/`. */
export function fixtureTree(): Record<string, Buffer> {
  const pattern = Buffer.alloc(70000);
  for (let i = 0; i < pattern.length; i++) pattern[i] = (i * 31 + 7) & 0xff;
  return {
    'package.json': Buffer.from('{"name":"fixture","version":"1.0.0"}\n'),
    'empty.txt': Buffer.alloc(0),
    'zeros.bin': Buffer.alloc(2048),
    'sub/dir/pattern.bin': pattern,
    'sub/after-zeros.txt': Buffer.from('written after a run of zero blocks\n'),
    'sub/odd.bin': Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28]),
    'z-last.txt': Buffer.from('last\n')
  };
}
