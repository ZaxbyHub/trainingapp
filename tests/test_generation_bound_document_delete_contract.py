"""Real app/store contract checks for generation-bound single-document deletion."""

import gc
import uuid
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

import api_server
from auth import authenticate
from document_processor import DocumentChunk
from pack_manager import PackManager
from vector_store import VectorStore


class StubEmbeddingModel:
    def __init__(self, model_name=None):
        self.model_name = model_name or "stub"

    def encode(self, texts):
        return [[0.1] * 384 for _ in texts]

    def encode_single(self, text):
        return [0.1] * 384


def make_store(tmp_path):
    with patch("vector_store.EmbeddingModel", StubEmbeddingModel):
        return VectorStore(db_path=str(tmp_path / "db"), embedding_model="stub")


def make_manager(store, tmp_path):
    return PackManager(store, packs_root=tmp_path / "packs")


def ordinary_chunks():
    return [
        DocumentChunk(
            text="Ordinary isolated document content.",
            source="ordinary-isolated.txt",
            chunk_index=0,
            doc_id="ordinary-isolated-doc",
        )
    ]


def bind_api(monkeypatch, manager):
    engine = SimpleNamespace(
        get_all_documents=manager.list_user_documents,
        _shared_pack_manager=manager,
    )
    monkeypatch.setattr(api_server, "engine", engine)
    monkeypatch.setattr(api_server, "pack_manager", manager)
    monkeypatch.setitem(
        api_server.app.dependency_overrides,
        authenticate,
        lambda: {"authenticated": True, "method": "test"},
    )
    return TestClient(api_server.app, raise_server_exceptions=False)


def listed_generation(client):
    response = client.get("/documents")
    assert response.status_code == 200, response.text
    row = next(
        item
        for item in response.json()["documents"]
        if item.get("doc_id") == "ordinary-isolated-doc"
    )
    return row["generation"]


def delete_url(generation):
    return (
        "/documents/"
        + quote("ordinary-isolated-doc", safe="")
        + "?generation="
        + generation
    )


def assert_canonical_uuid4(value):
    parsed = uuid.UUID(value)
    assert str(parsed) == value
    assert parsed.version == 4
    assert parsed.variant == uuid.RFC_4122


@pytest.mark.integration
def test_generation_is_backfilled_stable_and_bound_to_the_current_incarnation(
    tmp_path, monkeypatch
):
    store = make_store(tmp_path)
    chunks = ordinary_chunks()
    assert store.add_chunks(chunks) == 1

    # Reopen a legacy row without the new field. Startup must persist one token.
    store.metadata["documents"]["ordinary-isolated-doc"].pop("generation")
    store._save_metadata()
    del store
    gc.collect()

    store = make_store(tmp_path)
    backfilled = store.metadata["documents"]["ordinary-isolated-doc"]["generation"]
    assert_canonical_uuid4(backfilled)
    del store
    gc.collect()

    store = make_store(tmp_path)
    assert store.metadata["documents"]["ordinary-isolated-doc"]["generation"] == backfilled
    manager = make_manager(store, tmp_path)
    client = bind_api(monkeypatch, manager)

    generation = listed_generation(client)
    assert generation == backfilled
    assert store.add_chunks(chunks) == 0
    assert listed_generation(client) == generation

    appended = DocumentChunk(
        text="Additional content from the same logical document.",
        source="ordinary-isolated.txt",
        chunk_index=1,
        doc_id="ordinary-isolated-doc",
    )
    assert store.add_chunks([appended]) == 1
    appended_generation = listed_generation(client)
    assert_canonical_uuid4(appended_generation)
    assert appended_generation != generation
    stale_before_append = client.delete(delete_url(generation))
    assert stale_before_append.status_code == 409
    assert stale_before_append.json() == {
        "code": "stale_generation",
        "detail": "The selected document generation no longer matches",
    }
    generation = appended_generation

    missing = client.delete(
        "/documents/ordinary-isolated-doc"
    )
    assert missing.status_code == 428
    assert missing.json() == {"detail": "Document generation is required"}

    malformed = client.delete(delete_url("not-a-uuid"))
    assert malformed.status_code == 422
    assert malformed.json() == {"detail": "Invalid document generation"}

    duplicate = client.delete(
        "/documents/ordinary-isolated-doc?generation="
        + generation
        + "&generation="
        + generation
    )
    assert duplicate.status_code == 422
    assert duplicate.json() == {"detail": "Invalid document generation"}

    stale_generation = str(uuid.uuid4())
    stale = client.delete(delete_url(stale_generation))
    assert stale.status_code == 409
    assert stale.json() == {
        "code": "stale_generation",
        "detail": "The selected document generation no longer matches",
    }
    assert "ordinary-isolated-doc_0" in store.collection.get()["ids"]

    entry = store.metadata["documents"]["ordinary-isolated-doc"]
    entry["pack_id"] = "synthetic-protected-pack"
    store._save_metadata()
    protected = client.delete(delete_url(generation))
    assert protected.status_code == 409
    assert protected.json() == {"detail": "Document cannot be deleted"}
    assert len(store.collection.get()["ids"]) == 2
    entry.pop("pack_id")
    store._save_metadata()

    deleted = client.delete(delete_url(generation))
    assert deleted.status_code == 200, deleted.text
    assert deleted.json() == {"status": "deleted"}
    assert store.get_all_documents() == []

    assert store.add_chunks(chunks) == 1
    replacement_generation = listed_generation(client)
    assert_canonical_uuid4(replacement_generation)
    assert replacement_generation != generation
    replacement_stale = client.delete(delete_url(generation))
    assert replacement_stale.status_code == 409
    assert replacement_stale.json() == stale.json()

    monkeypatch.setattr(api_server, "engine", None)
    monkeypatch.setattr(api_server, "pack_manager", None)
    del client, manager, store
    gc.collect()
    reopened = make_store(tmp_path)
    assert (
        reopened.metadata["documents"]["ordinary-isolated-doc"]["generation"]
        == replacement_generation
    )


@pytest.mark.integration
def test_generation_bound_pending_delete_recovers_after_store_reopen(
    tmp_path, monkeypatch
):
    store = make_store(tmp_path)
    chunks = ordinary_chunks()
    assert store.add_chunks(chunks) == 1
    manager = make_manager(store, tmp_path)
    client = bind_api(monkeypatch, manager)
    generation = listed_generation(client)

    collection = store.collection
    collection_type = type(collection)
    original_delete = collection_type.delete
    failure = {"remaining": 1}

    def fail_once(self, *args, **kwargs):
        if self is collection and failure["remaining"]:
            failure["remaining"] -= 1
            raise RuntimeError("ordinary transient store failure")
        return original_delete(self, *args, **kwargs)

    with monkeypatch.context() as scoped:
        scoped.setattr(collection_type, "delete", fail_once)
        failed = client.delete(delete_url(generation))
    assert failed.status_code == 500
    marker = store.metadata["pending_user_deletes"]["ordinary-isolated-doc"]
    assert marker["generation"] == generation
    assert "ordinary-isolated-doc_0" in store.collection.get()["ids"]

    # Simulate an exact pending marker written by the pre-generation store.
    marker.pop("generation")
    store._save_metadata()

    monkeypatch.setattr(api_server, "engine", None)
    monkeypatch.setattr(api_server, "pack_manager", None)
    del client, manager, store
    gc.collect()

    reopened = make_store(tmp_path)
    manager = make_manager(reopened, tmp_path)
    client = bind_api(monkeypatch, manager)
    recovered = client.delete(delete_url(generation))
    assert recovered.status_code == 200, recovered.text
    assert recovered.json() == {"status": "deleted"}
    assert reopened.collection.get()["ids"] == []
    assert reopened.metadata.get("pending_user_deletes", {}) == {}


def test_generation_is_not_visible_when_metadata_persistence_fails(
    tmp_path, monkeypatch
):
    store = make_store(tmp_path)
    chunks = ordinary_chunks()
    original_save = store._save_metadata

    def fail_metadata_save():
        raise OSError("ordinary metadata persistence failure")

    monkeypatch.setattr(store, "_save_metadata", fail_metadata_save)
    with pytest.raises(OSError, match="metadata persistence"):
        store.add_chunks(chunks)
    assert store.get_all_documents() == []
    assert store.collection.get()["ids"] == []

    monkeypatch.setattr(store, "_save_metadata", original_save)
    # The failed metadata commit rolls its exact newly inserted chunks back;
    # retry creates the incarnation and persists its generation together.
    assert store.add_chunks(chunks) == 1
    rows = store.get_all_documents()
    assert len(rows) == 1
    assert_canonical_uuid4(rows[0]["generation"])


def test_document_id_and_store_errors_precede_generation_validation(
    monkeypatch,
):
    monkeypatch.setitem(
        api_server.app.dependency_overrides,
        authenticate,
        lambda: {"authenticated": True, "method": "test"},
    )
    monkeypatch.setattr(api_server, "engine", None)
    monkeypatch.setattr(api_server, "pack_manager", None)
    client = TestClient(api_server.app, raise_server_exceptions=False)

    invalid_id = client.delete("/documents/%FF?generation=invalid")
    assert invalid_id.status_code == 422
    assert invalid_id.json() == {"detail": "Invalid document id"}

    unavailable = client.delete("/documents/ordinary-isolated-doc?generation=invalid")
    assert unavailable.status_code == 503
    assert unavailable.json() == {"detail": "Engine not initialized"}

    unavailable_without_token = client.delete("/documents/ordinary-isolated-doc")
    assert unavailable_without_token.status_code == 503
    assert unavailable_without_token.json() == {"detail": "Engine not initialized"}


@pytest.mark.integration
def test_existing_generation_rotates_before_a_partial_batch_failure(
    tmp_path, monkeypatch
):
    store = make_store(tmp_path)
    assert store.add_chunks(ordinary_chunks()) == 1
    manager = make_manager(store, tmp_path)
    client = bind_api(monkeypatch, manager)
    selected_generation = listed_generation(client)

    appended_chunks = [
        DocumentChunk(
            text="First newly committed batch.",
            source="ordinary-isolated.txt",
            chunk_index=1,
            doc_id="ordinary-isolated-doc",
        ),
        DocumentChunk(
            text="Second batch that will fail.",
            source="ordinary-isolated.txt",
            chunk_index=2,
            doc_id="ordinary-isolated-doc",
        ),
    ]
    collection = store.collection
    collection_type = type(collection)
    original_add = collection_type.add
    calls = {"count": 0}

    def fail_second_batch(self, *args, **kwargs):
        if self is collection:
            calls["count"] += 1
            if calls["count"] == 2:
                raise RuntimeError("ordinary second-batch store failure")
        return original_add(self, *args, **kwargs)

    with monkeypatch.context() as scoped:
        scoped.setattr(collection_type, "add", fail_second_batch)
        with pytest.raises(RuntimeError, match="second-batch store failure"):
            store.add_chunks(appended_chunks, chunk_batch_size=1)

    current_generation = listed_generation(client)
    assert_canonical_uuid4(current_generation)
    assert current_generation != selected_generation
    chunk_ids = set(store.collection.get()["ids"])
    assert "ordinary-isolated-doc_0" in chunk_ids
    assert "ordinary-isolated-doc_1" in chunk_ids
    assert "ordinary-isolated-doc_2" not in chunk_ids

    stale = client.delete(delete_url(selected_generation))
    assert stale.status_code == 409
    assert stale.json() == {
        "code": "stale_generation",
        "detail": "The selected document generation no longer matches",
    }
