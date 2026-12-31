"""Validate staged downloads against the hashes from this build before publishing."""

import base64
import hashlib
import os
import sys
from pathlib import Path

PACKAGES = {
    "Notebook-macos-arm64.zip": "MAC_HASH",
    "Notebook-windows-x64-setup.exe": "WINDOWS_HASH",
    "Notebook-linux-x64.AppImage": "APPIMAGE_HASH",
    "Notebook-linux-x64.deb": "DEB_HASH",
}


def verify(directory: Path, expected: dict[str, str], public_key: str) -> None:
    key = None
    if public_key:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

        raw = bytes.fromhex(public_key) if len(public_key) == 64 else base64.b64decode(public_key, validate=True)
        key = Ed25519PublicKey.from_public_bytes(raw)
    for name, digest in expected.items():
        package = directory / name
        if not package.stat().st_size:
            raise ValueError(f"Empty download {name}")
        with package.open("rb") as stream:
            actual = hashlib.file_digest(stream, "sha256").hexdigest()
        checksum = (directory / f"{name}.sha256").read_text("ascii").split()
        if actual != digest or checksum != [actual, name]:
            raise ValueError(f"Checksum mismatch for {name}")
        if key is not None:
            signature = bytes.fromhex((directory / f"{name}.sig").read_text("ascii").strip())
            key.verify(signature, actual.encode("ascii"))
        print(f"Verified {name}")


if __name__ == "__main__":
    verify(Path(sys.argv[1]), {name: os.environ[var] for name, var in PACKAGES.items()},
           os.getenv("NOTEBOOK_UPDATE_PUBLIC_KEY", "").strip())
