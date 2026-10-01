"""Explicit local NLP/BM25 artifact setup; never constructs a model API provider."""
import argparse
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import platform
from clbench_mem0 import BM25_REVISION


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--lock", type=Path, required=True)
    parser.add_argument("--allow-model-download", action="store_true")
    args = parser.parse_args()
    if not args.allow_model_download:
        parser.error("explicit --allow-model-download required for declared BM25/NLP setup")
    args.cache.mkdir(parents=True, exist_ok=True)
    os.environ.update(FASTEMBED_CACHE_PATH=str(args.cache / "fastembed"),
                      HF_HOME=str(args.cache / "huggingface"),
                      HUGGINGFACE_HUB_CACHE=str(args.cache / "huggingface/hub"),
                      XDG_CACHE_HOME=str(args.cache / "xdg"),
                      MEM0_DIR=str(args.cache / "mem0-setup-state"), MEM0_TELEMETRY="false",
                      HF_HUB_DISABLE_TELEMETRY="1")
    import onnxruntime
    onnxruntime.disable_telemetry_events()
    from fastembed import SparseTextEmbedding
    import spacy
    # Exact model wheel is hash-locked; prevent Mem0 from auto-installing it.
    if not spacy.util.is_package("en_core_web_sm"):
        raise RuntimeError("hash-locked English NLP artifact missing; no automatic installation")
    full = spacy.load("en_core_web_sm")
    if not full.has_pipe("ner") or not full.has_pipe("lemmatizer"):
        raise RuntimeError("full native NLP pipelines unavailable")
    # HF Hub1.33's stricter offline completeness check rejected FastEmbed's partial
    # snapshot. Download the complete same revision during declared setup only.
    from huggingface_hub import snapshot_download
    revision = BM25_REVISION
    snapshot = snapshot_download(repo_id="Qdrant/bm25", revision=revision,
                                 cache_dir=os.environ["FASTEMBED_CACHE_PATH"])
    encoder = SparseTextEmbedding(model_name="Qdrant/bm25", cache_dir=os.environ["FASTEMBED_CACHE_PATH"],
                                  specific_model_path=snapshot, local_files_only=True)
    if not list(encoder.embed(["offline native hybrid retrieval setup fixture"])):
        raise RuntimeError("BM25 prewarm failed")
    artifacts = []
    for path in sorted(args.cache.rglob("*")):
        if path.is_file() and "mem0-setup-state" not in path.parts and not path.name.endswith(".lock"):
            artifacts.append({"path": str(path.relative_to(args.cache)), "bytes": path.stat().st_size,
                              "sha256": hashlib.sha256(path.read_bytes()).hexdigest()})
    manifest = {
        "kind": "offline-memory-sdk-setup", "date": "2026-10-01", "provider_calls": 0,
        "python": platform.python_version(), "platform": platform.platform(),
        "lock_sha256": hashlib.sha256(args.lock.read_bytes()).hexdigest(),
        "installed_packages": dict(sorted((d.metadata["Name"], d.version)
                                           for d in importlib.metadata.distributions())),
        "bm25": "Qdrant/bm25", "bm25_revision": revision, "nlp": "en_core_web_sm==3.8.0",
        "local_model_artifacts": artifacts,
    }
    args.manifest.parent.mkdir(parents=True, exist_ok=True)
    args.manifest.write_text(json.dumps(manifest, indent=2) + "\n")
    print(json.dumps({"manifest": str(args.manifest), "artifact_files": len(artifacts), "provider_calls": 0}))


if __name__ == "__main__":
    main()
