"""Stage only the public BGE weights for the Windows CI performance suites."""

import hashlib
import shutil
import ssl
from pathlib import Path
from urllib.request import urlopen

import certifi

REVISION = "5c38ec7c405ec4b44b94cc5a9bb96e735b38267a"
SHA256 = "3c9f31665447c8911517620762200d2245a2518d6e7208acc78cd9db317e21ad"
URL = f"https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/{REVISION}/model.safetensors"
MODEL = Path(__file__).resolve().parents[3] / "models" / "bge-small-en-v1.5"


def stage():
    target = MODEL / "model.safetensors"
    part = target.with_suffix(".part")
    try:
        # Server Core can lack the issuer in its system trust store.
        context = ssl.create_default_context(cafile=certifi.where())
        with urlopen(URL, timeout=120, context=context) as response, part.open("wb") as dest:
            shutil.copyfileobj(response, dest)
        with part.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != SHA256:
                raise ValueError("BGE weights digest mismatch")
        part.replace(target)
    finally:
        part.unlink(missing_ok=True)


if __name__ == "__main__":
    stage()
    from sentence_transformers import SentenceTransformer

    model = SentenceTransformer(str(MODEL), local_files_only=True, device="cpu")
    if model.encode(["CI smoke test"]).shape != (1, 384):
        raise ValueError("Unexpected BGE embedding shape")
    print(f"BGE local CPU encode verified: {SHA256}")
