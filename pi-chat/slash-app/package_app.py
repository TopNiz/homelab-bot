#!/usr/bin/env python3
"""Write the Apps-Engine source ZIP to stdout. No dependencies are required."""

import io
import json
from pathlib import Path
import sys
import zipfile

ROOT = Path(__file__).parent
FILES = ('app.json', 'PiSessionResetApp.ts', 'icon.svg', 'i18n/en.json')


def package():
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED) as bundle:
        bundle.writestr('.packagedby', json.dumps({'tool': 'homelab-bot', 'version': '1.0.0'}))
        for name in FILES:
            bundle.writestr(name, (ROOT / name).read_bytes())
    return out.getvalue()


if __name__ == '__main__':
    sys.stdout.buffer.write(package())
