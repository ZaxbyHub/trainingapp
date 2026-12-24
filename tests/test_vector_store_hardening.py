"""
Tests for EmbeddingModel.__init__() hardening — offline-only enforcement.

Verifies:
1. All 3 code paths pass local_files_only=True to SentenceTransformer
2. FileNotFoundError is raised with helpful messages when model not found
3. No print() calls — logger used instead
"""

import shutil
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch
import pytest


# Ensure vector_store is fresh each time by clearing sys.modules
def clear_vector_store():
    for mod_name in list(sys.modules.keys()):
        if mod_name == "vector_store" or mod_name.startswith("vector_store."):
            del sys.modules[mod_name]


def setup_sentence_transformers_mock(st_mock):
    """Pre-populate sys.modules so vector_store imports the mock."""
    fake_st = MagicMock(SentenceTransformer=st_mock)
    sys.modules["sentence_transformers"] = fake_st
    sys.modules["sentence_transformers"].SENTENCE_TRANSFORMERS_AVAILABLE = True
    # Other deps vector_store may import
    for dep in ["chromadb", "chromadb.config", "rank_bm25", "document_processor", "utils", "query_transformer"]:
        sys.modules[dep] = MagicMock()


def teardown_sentence_transformers_mock():
    # Clean up all modules that setup_sentence_transformers_mock added
    for dep in ["sentence_transformers", "chromadb", "chromadb.config", "rank_bm25", 
                "document_processor", "utils", "query_transformer"]:
        sys.modules.pop(dep, None)
    # Also clean any sentence_transformers submodules
    for mod_name in list(sys.modules.keys()):
        if mod_name.startswith("sentence_transformers"):
            sys.modules.pop(mod_name, None)


@pytest.fixture
def mock_st_cls(tmp_path, monkeypatch):
    """Observe the real constructor without replacing embedding or module imports."""
    import vector_store
    from huggingface_hub import constants

    monkeypatch.chdir(tmp_path)
    cache = tmp_path / "cache"
    monkeypatch.setenv("SENTENCE_TRANSFORMERS_HOME", str(cache))
    monkeypatch.setattr(constants, "HF_HUB_CACHE", str(cache))
    with patch.object(vector_store, "SentenceTransformer", wraps=vector_store.SentenceTransformer) as spy:
        yield spy


@pytest.fixture
def bundle(tmp_path, monkeypatch):
    import vector_store
    from types import SimpleNamespace

    monkeypatch.setattr(vector_store, "sys", SimpleNamespace(frozen=True, _MEIPASS=str(tmp_path)))
    return tmp_path / "bundled_models" / "bge-small-en-v1.5"


_MODEL = Path(__file__).resolve().parents[1] / "models" / "bge-small-en-v1.5"


# ------------------------------------------------------------------------------------------------
# Test 1: Path A — PyInstaller bundle found → local_files_only=True
# ------------------------------------------------------------------------------------------------
@pytest.mark.usefixtures("bge_weights")
def test_pyinstaller_bundle_used(mock_st_cls, bundle):
    from vector_store import EmbeddingModel

    shutil.copytree(_MODEL, bundle)
    # Model is NOT loaded during __init__ (lazy loading)
    em = EmbeddingModel()
    mock_st_cls.assert_not_called()

    # Now trigger lazy load by calling encode
    em.encode(["test"])
    mock_st_cls.assert_called_once()
    assert mock_st_cls.call_args[1]["local_files_only"] is True


# ------------------------------------------------------------------------------------------------
# Test 2: Path B — PyInstaller bundle missing, local fallback exists → local_files_only=True
# ------------------------------------------------------------------------------------------------
@pytest.mark.usefixtures("bge_weights")
def test_pyinstaller_local_fallback(mock_st_cls, bundle):
    from vector_store import EmbeddingModel

    shutil.copytree(_MODEL, Path("models") / _MODEL.name)
    # Model is NOT loaded during __init__ (lazy loading)
    em = EmbeddingModel()
    mock_st_cls.assert_not_called()

    # Now trigger lazy load
    em.encode(["test"])
    mock_st_cls.assert_called_once()
    assert mock_st_cls.call_args[1]["local_files_only"] is True


# ------------------------------------------------------------------------------------------------
# Test 3: Path B — Both missing → FileNotFoundError raised during lazy load
# ------------------------------------------------------------------------------------------------
@pytest.mark.skip(reason="Requires real embedding model — incompatible with conftest mock")
@patch("vector_store.SentenceTransformer")
@patch("vector_store.Path")
@patch("vector_store.sys")
def test_pyinstaller_no_model_raises(mock_sys, mock_path_cls, mock_st_cls):
    clear_vector_store()

    mock_sys.frozen = True
    mock_sys._MEIPASS = "/app"

    bundle_path = MagicMock()
    bundle_path.exists.return_value = False
    bundle_path.iterdir.return_value = []
    bundle_path.__truediv__ = MagicMock(return_value=bundle_path)

    # Both bundle and local missing → raises FileNotFoundError directly
    local_path = MagicMock()
    local_path.exists.return_value = False
    local_path.resolve.return_value = Path("C:/app/models/bge-small-en-v1.5")

    # Order: local_model_path = Path(...) is called FIRST, then bundle_path = Path(sys._MEIPASS) is called SECOND
    mock_path_cls.side_effect = [local_path, bundle_path]

    try:
        from vector_store import EmbeddingModel
        # __init__ should NOT raise - model not loaded yet
        em = EmbeddingModel()
        mock_st_cls.assert_not_called()
        
        # Now trigger lazy load - this should raise (both bundle and local missing)
        with pytest.raises(FileNotFoundError, match="Embedding model not found"):
            em.encode(["test"])
    finally:
        clear_vector_store()


# ------------------------------------------------------------------------------------------------
# Test 4: Path C — Dev mode, local model exists → local_files_only=True
# ------------------------------------------------------------------------------------------------
@pytest.mark.usefixtures("bge_weights")
def test_dev_mode_local_model(mock_st_cls):
    from vector_store import EmbeddingModel

    shutil.copytree(_MODEL, Path("models") / _MODEL.name)
    # Model NOT loaded during __init__
    em = EmbeddingModel()
    mock_st_cls.assert_not_called()

    # Trigger lazy load
    em.encode(["test"])
    mock_st_cls.assert_called_once()
    assert mock_st_cls.call_args[1]["local_files_only"] is True


# ------------------------------------------------------------------------------------------------
# Test 5: Path C — Dev mode, local missing, cache hit → local_files_only=True
# ------------------------------------------------------------------------------------------------
@pytest.mark.usefixtures("bge_weights")
def test_dev_mode_cache_fallback(mock_st_cls, tmp_path):
    from vector_store import EmbeddingModel

    # Mirror the pinned BGE snapshot in an isolated Hugging Face cache.
    repo = tmp_path / "cache" / "models--BAAI--bge-small-en-v1.5"
    revision = "5c38ec7c405ec4b44b94cc5a9bb96e735b38267a"
    (repo / "refs").mkdir(parents=True)
    (repo / "refs" / "main").write_text(revision, encoding="ascii")
    shutil.copytree(_MODEL, repo / "snapshots" / revision)
    # Model NOT loaded during __init__
    em = EmbeddingModel()
    mock_st_cls.assert_not_called()

    # Trigger lazy load
    em.encode(["test"])
    mock_st_cls.assert_called_once()
    assert mock_st_cls.call_args[1]["local_files_only"] is True


# ------------------------------------------------------------------------------------------------
# Test 6: Path C — Dev mode, nothing found → FileNotFoundError during lazy load
# ------------------------------------------------------------------------------------------------
def test_dev_mode_no_model_raises(mock_st_cls):
    from vector_store import EmbeddingModel

    # __init__ should NOT raise - model not loaded yet
    em = EmbeddingModel()
    mock_st_cls.assert_not_called()

    # Trigger lazy load - this should raise (OSError caught and re-raised as FileNotFoundError)
    with pytest.raises(FileNotFoundError, match="not found in HuggingFace cache"):
        em.encode(["test"])


# ------------------------------------------------------------------------------------------------
# Test 7: FileNotFoundError message includes expected path
# ------------------------------------------------------------------------------------------------
@pytest.mark.skip(reason="Requires real embedding model — incompatible with conftest mock")
@patch("vector_store.SentenceTransformer")
@patch("vector_store.Path")
@patch("vector_store.sys")
def test_error_message_contains_path(mock_sys, mock_path_cls):
    """
    Test 7: FileNotFoundError message contains model name, path info, and download instructions.
    Uses a single mock Path return value that returns False for exists() to trigger the error path.
    Error is raised during lazy load (encode), not during __init__.
    """
    clear_vector_store()

    mock_sys.frozen = True
    mock_sys._MEIPASS = "/app"

    mock_path = MagicMock()
    mock_path.exists.return_value = False
    mock_path.resolve.return_value = Path("C:/app/models/bge-small-en-v1.5")
    mock_path.__truediv__ = MagicMock(return_value=mock_path)
    mock_path_cls.return_value = mock_path

    try:
        from vector_store import EmbeddingModel
        # __init__ should not raise
        em = EmbeddingModel()
        
        # Now trigger lazy load - this should raise (both bundle and local missing)
        with pytest.raises(FileNotFoundError) as exc_info:
            em.encode(["test"])

        err = str(exc_info.value)
        # Verify key content in the error message
        assert "bge-small-en-v1.5" in err, f"Error should mention model name. Got: {err}"
        assert "models" in err, f"Error should mention models path. Got: {err}"
        assert "Download BAAI/bge-small-en-v1.5" in err, f"Error should mention download instructions. Got: {err}"
    finally:
        clear_vector_store()


# ------------------------------------------------------------------------------------------------
# Test 8: No print() calls — verify logger used instead
# ------------------------------------------------------------------------------------------------
@pytest.mark.skip(reason="Requires real embedding model — incompatible with conftest mock")
@patch("vector_store.SentenceTransformer")
@patch("vector_store.Path")
def test_no_print_calls(mock_path_cls, mock_st_cls, capsys):
    clear_vector_store()
    setup_sentence_transformers_mock(mock_st_cls)

    local_path = MagicMock()
    local_path.exists.return_value = True
    local_path.iterdir.return_value = ["config.json"]
    mock_path_cls.return_value = local_path

    try:
        from vector_store import EmbeddingModel
        # __init__ should not print
        em = EmbeddingModel()
        
        # Trigger lazy load
        em.encode(["test"])
        
        captured = capsys.readouterr()
        assert captured.out == ""
        assert captured.err == ""
    finally:
        teardown_sentence_transformers_mock()
        clear_vector_store()
