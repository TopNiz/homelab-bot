"""Create an allowlisted, credential-free Linux snapshot of the cloned skills."""
from pathlib import Path
import subprocess
import sys

SELECTED = ("extract-text", "write-html", "md2pdf", "powerpoint")


def prepare(repository: Path, destination: Path):
    if destination.exists():
        raise RuntimeError("Selected skill snapshot already exists")
    destination.mkdir(mode=0o755)
    result = subprocess.run(
        ["git", "-C", str(repository), "ls-files", "-z", "--", *SELECTED],
        check=True, capture_output=True,
    )
    for entry in result.stdout.split(b"\0"):
        if not entry:
            continue
        rel = Path(entry.decode())
        source = repository / rel
        if rel.parts[0] not in SELECTED or rel.name == ".env" or not source.resolve().is_relative_to(repository.resolve()):
            raise RuntimeError("Unsafe skill snapshot input")
        target = destination / rel
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
        target.write_bytes(source.read_bytes())
        target.chmod(0o755 if source.stat().st_mode & 0o111 else 0o644)
    notes = {
        "extract-text": "Tika access is already configured through the local credential relay. Use the supplied environment variables. Do not create .env files, request credentials, or call the remote Tika service directly. Files must stay in the document workspace. Maximum input size is 25 MiB.",
        "write-html": "Write requested outputs only inside the document workspace. Do not publish pages or submit forms unless the current user explicitly requests that action.",
        "md2pdf": "Pandoc, WeasyPrint, Perl, PyMuPDF, and Linux fonts are installed. Use /opt/skills/md2pdf/md2pdf.sh. Do not run Homebrew or install packages. Linux font fallbacks are already configured.",
        "powerpoint": "Python and python-pptx are installed in the default Python environment. Use python directly, not uv sync. LibreOffice and Poppler are installed for visual validation. Use DeepSeek through read to inspect rendered slide images. No private template library was copied; use a user-supplied presentation or an explicitly requested new deck.",
        "web-search": "The owner explicitly approved headless browsing on this server. That satisfies the confirmation requirement below. Use the configured Chromium browser in headless mode, with the persistent homelab-bot session and /workspace/.playwright/profiles/homelab-bot profile. The public-web proxy blocks private addresses. Do not change the proxy or sandbox configuration. Browser configuration is /workspace/.playwright/cli.config.json. Stop and report captchas rather than attempting to bypass them.",
        "web-browser": "The owner explicitly approved headless browsing on this server. That satisfies the confirmation requirement below. Use the configured Chromium browser in headless mode, with the persistent homelab-bot session and /workspace/.playwright/profiles/homelab-bot profile. The public-web proxy blocks private addresses. Do not change the proxy or sandbox configuration. Browser configuration is /workspace/.playwright/cli.config.json. Do not use personal accounts, submit forms, or change websites without explicit authorization in the current request.",
    }
    for name in SELECTED:
        path = destination / name / "SKILL.md"
        text = path.read_text()
        boundary = text.find("\n---", 3)
        if not text.startswith("---\n") or boundary < 0:
            raise RuntimeError("Invalid selected skill frontmatter")
        boundary += len("\n---")
        text = text[:boundary] + "\n\n## Configured container environment\n\n" + notes[name] + "\n" + text[boundary:]
        if name == "md2pdf":
            text = text.replace('$HOME/.agents/skills/md2pdf', '/opt/skills/md2pdf')
        path.write_text(text)
    css = destination / "md2pdf/style.css"
    css.write_text(css.read_text().replace('"Arial Unicode MS"', '"Noto Sans"').replace('"Apple Color Emoji"', '"Noto Color Emoji"').replace('"Helvetica Neue"', '"Liberation Sans"').replace('"Menlo"', '"DejaVu Sans Mono"'))
    if sorted(p.name for p in destination.iterdir()) != sorted(SELECTED):
        raise RuntimeError("Unexpected skill snapshot contents")


if __name__ == "__main__":
    prepare(Path(sys.argv[1]), Path(sys.argv[2]))
    print("Selected Linux skill snapshot: PASS")
