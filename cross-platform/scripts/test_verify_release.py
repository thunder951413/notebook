import base64
import hashlib
import tempfile
import unittest
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from verify_release import PACKAGES, verify


class ReleaseVerificationTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        key = Ed25519PrivateKey.generate()
        self.public = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        self.hashes = {}
        for name in PACKAGES:
            data = name.encode("ascii")
            digest = hashlib.sha256(data).hexdigest()
            self.hashes[name] = digest
            (self.root / name).write_bytes(data)
            (self.root / (name + ".sha256")).write_text(f"{digest}  {name}\n")
            (self.root / (name + ".sig")).write_text(key.sign(digest.encode("ascii")).hex())
        self.name = next(iter(PACKAGES))

    def test_signed_and_unsigned(self):
        for key in ("", self.public.hex(), base64.b64encode(self.public).decode("ascii")):
            verify(self.root, self.hashes, key)

    def test_replaced_package_and_checksum(self):
        (self.root / self.name).write_bytes(b"other")
        digest = hashlib.sha256(b"other").hexdigest()
        (self.root / (self.name + ".sha256")).write_text(f"{digest}  {self.name}")
        with self.assertRaises(ValueError):
            verify(self.root, self.hashes, "")

    def test_invalid_or_missing_signature(self):
        path = self.root / (self.name + ".sig")
        path.write_text("00" * 64)
        with self.assertRaises(InvalidSignature):
            verify(self.root, self.hashes, self.public.hex())
        path.unlink()
        with self.assertRaises(FileNotFoundError):
            verify(self.root, self.hashes, self.public.hex())

    def test_checksum_must_identify_download(self):
        (self.root / (self.name + ".sha256")).write_text(f"{self.hashes[self.name]}  other")
        with self.assertRaises(ValueError):
            verify(self.root, self.hashes, "")
