#!/usr/bin/env python3
"""Compile the Apps-Engine source with Bun and write the ZIP to stdout."""

import io
import json
from pathlib import Path
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parent
FILES = ('app.json', 'icon.svg', 'i18n/en.json')
COMPILE = '''
const result = await Bun.build({entrypoints: [process.argv[1]], format: 'cjs',
    packages: 'external', target: 'node', write: false, sourceMap: 'none'});
if (!result.success || result.outputs.length !== 1) process.exit(1);
await Bun.write(Bun.stdout, result.outputs[0]);
'''


def package():
    script = subprocess.check_output(['bun', '-e', COMPILE, str(ROOT / 'PiSessionResetApp.ts')])
    if not script:
        raise ValueError('The App compilation returned no output')
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED) as bundle:
        bundle.writestr('.packagedby', json.dumps({'tool': 'homelab-bot', 'version': '1.0.0'}))
        bundle.writestr('PiSessionResetApp.js', script)
        for name in FILES:
            bundle.writestr(name, (ROOT / name).read_bytes())
    return out.getvalue()


if __name__ == '__main__':
    sys.stdout.buffer.write(package())
