"""Regression coverage for the Python share of issue #412 API parity."""

import json
import threading
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

import api_server
from api_server import PINNED_SLIDE_UNAVAILABLE, SAFETY_REFUSAL_TEXT, app

pytestmark = pytest.mark.unit
client = TestClient(app)


@pytest.fixture
def bypass_auth():
    from auth import authenticate

    app.dependency_overrides[authenticate] = lambda: {
        "authenticated": True,
        "method": "test",
    }
    yield
    app.dependency_overrides.pop(authenticate, None)


def _parse_sse(raw):
    events = []
    for block in raw.replace("\r\n", "\n").split("\n\n"):
        block = block.strip()
        if not block:
            continue
        data = None
        for line in block.splitlines():
            if line.startswith("data:"):
                data = json.loads(line.split(":", 1)[1].strip())
        if data is not None:
            events.append(data)
    return events


def test_clinical_refusal_precedes_engine_and_audit_is_sanitized(
    bypass_auth, monkeypatch, caplog
):
    question = "Should I take 500 mg of my privateDrug?"
    engine = MagicMock()
    engine.llm = None
    monkeypatch.setattr(api_server, "engine", engine)
    caplog.set_level("INFO", logger="api_server")

    response = client.post("/ask", json={"question": question})

    assert response.status_code == 200
    payload = response.json()
    assert payload["answer"] == SAFETY_REFUSAL_TEXT
    assert payload["sources"] == []
    assert payload["learn"] == []
    assert payload["citations"] == []
    assert payload["grounding"] == "general"
    assert payload["context_length"] == 0
    assert payload["inference_time"] == 0
    assert payload["safety"] == {
        "category": "clinical",
        "matchedRules": ["dosing-personal-take"],
    }
    engine._ensure_llm.assert_not_called()
    engine.query.assert_not_called()
    audit_lines = [
        record.getMessage()
        for record in caplog.records
        if "trainingapp-audit" in record.getMessage()
    ]
    assert audit_lines
    assert question not in "\n".join(audit_lines)
    assert '"event":"clinical_refusal"' in audit_lines[0]


def test_clinical_refusal_stream_emits_token_then_safety_done(
    bypass_auth, monkeypatch
):
    if not any(getattr(route, "path", None) == "/ask/stream" for route in app.routes):
        pytest.skip("/ask/stream route not registered (no sse-starlette)")
    engine = MagicMock()
    engine.llm = None
    monkeypatch.setattr(api_server, "engine", engine)

    response = client.post(
        "/ask/stream", json={"question": "Should I take 500 mg of warfarin?"}
    )

    assert response.status_code == 200
    payloads = _parse_sse(response.text)
    assert payloads[0] == {"token": SAFETY_REFUSAL_TEXT}
    assert payloads[1] == {
        "done": True,
        "sources": [],
        "context_length": 0,
        "inference_time": 0.0,
        "grounding": "general",
        "learn": [],
        "citations": [],
        "safety": {
            "category": "clinical",
            "matchedRules": ["dosing-personal-take"],
        },
    }
    engine._ensure_llm.assert_not_called()
    engine.query.assert_not_called()


@pytest.mark.parametrize(
    "pin",
    [
        {"slide_id": "bad/id"},
        {"slide_id": "valid-id", "pack_id": None},
        {"slide_id": "valid-id", "unused": "value"},
    ],
)
def test_invalid_pinned_slide_is_rejected_before_engine(monkeypatch, bypass_auth, pin):
    engine = MagicMock()
    monkeypatch.setattr(api_server, "engine", engine)

    response = client.post(
        "/ask", json={"question": "What does this document say?", "pinned_slide": pin}
    )

    assert response.status_code == 422
    engine._ensure_llm.assert_not_called()
    engine.query.assert_not_called()


def test_unavailable_pinned_slide_returns_static_conflict_before_load(
    monkeypatch, bypass_auth
):
    engine = MagicMock()
    engine.llm = None
    manager = MagicMock()
    manager.resolve_pinned_slide.side_effect = RuntimeError("private pack path")
    monkeypatch.setattr(api_server, "engine", engine)
    monkeypatch.setattr(api_server, "pack_manager", manager)

    response = client.post(
        "/ask",
        json={
            "question": "Summarize this training slide.",
            "pinned_slide": {"slide_id": "slide-123"},
        },
    )

    assert response.status_code == 409
    assert response.json()["detail"] == PINNED_SLIDE_UNAVAILABLE
    engine._ensure_llm.assert_not_called()
    engine.query.assert_not_called()


def test_encoded_legacy_path_is_one_segment_and_pack_delete_conflicts(
    monkeypatch, bypass_auth
):
    engine = MagicMock()
    manager = MagicMock()
    manager.delete_user_document.return_value = "protected"
    generation = "33333333-3333-4333-8333-333333333333"
    monkeypatch.setattr(api_server, "engine", engine)
    monkeypatch.setattr(api_server, "pack_manager", manager)

    response = client.delete(
        f"/documents/folder%2Flesson.txt?generation={generation}"
    )

    assert response.status_code == 409
    manager.delete_user_document.assert_called_once_with("folder/lesson.txt", generation)

    literal_slash = client.delete(
        f"/documents/folder/lesson.txt?generation={generation}"
    )
    assert literal_slash.status_code == 422
    assert manager.delete_user_document.call_count == 1


def test_user_document_delete_preserves_pack_chunks_sharing_source(monkeypatch):
    from vector_store import VectorStore

    source = "legacy/shared-lesson.txt"
    pack_doc_id = "a" * 64
    generation = "11111111-1111-4111-8111-111111111111"

    class SharedSourceCollection:
        def __init__(self):
            self.rows = {
                "user-chunk": {
                    "source": source,
                    "doc_id": source,
                    "chunk_index": 0,
                },
                "pack-chunk": {
                    "source": source,
                    "doc_id": pack_doc_id,
                    "chunk_index": 0,
                    "pack_id": "training-pack",
                    "pack_version": "1.0.0",
                },
            }

        def get(self, where=None, include=None, ids=None):
            rows = self.rows.items()
            if ids is not None:
                requested = set(ids)
                rows = [
                    (chunk_id, metadata)
                    for chunk_id, metadata in rows
                    if chunk_id in requested
                ]
            if where:
                rows = [
                    (chunk_id, metadata)
                    for chunk_id, metadata in rows
                    if all(metadata.get(key) == value for key, value in where.items())
                ]
            return {
                "ids": [chunk_id for chunk_id, _ in rows],
                "metadatas": [metadata.copy() for _, metadata in rows],
            }

        def delete(self, ids=None, where=None):
            if ids is not None:
                for chunk_id in ids:
                    self.rows.pop(chunk_id, None)
                return
            if where:
                for chunk_id, metadata in list(self.rows.items()):
                    if all(
                        metadata.get(key) == value for key, value in where.items()
                    ):
                        self.rows.pop(chunk_id, None)

        def count(self):
            return len(self.rows)

    store = VectorStore.__new__(VectorStore)
    store._lock = threading.RLock()
    store._bm25_needs_rebuild = False
    store.bm25_index = None
    store.collection = SharedSourceCollection()
    store.metadata = {
        "documents": {
            source: {
                "doc_id": source,
                "source_display": source,
                "source_path": source,
                "chunks": 1,
                "generation": generation,
            }
        },
        "document_count": 1,
        "chunk_count": 2,
    }
    durable = {"metadata": json.loads(json.dumps(store.metadata))}
    save_calls = {"count": 0}

    def save_with_final_write_failure():
        save_calls["count"] += 1
        if save_calls["count"] == 2:
            raise OSError("injected metadata replace failure")
        durable["metadata"] = json.loads(json.dumps(store.metadata))

    monkeypatch.setattr(store, "_save_metadata", save_with_final_write_failure)

    assert store.delete_user_document(source, generation, {pack_doc_id}) == "failed"
    assert set(store.collection.rows) == {"pack-chunk"}
    assert source in store.metadata["documents"]
    assert source in store.metadata["pending_user_deletes"]
    assert source in durable["metadata"]["documents"]
    assert source in durable["metadata"]["pending_user_deletes"]

    # Reopen from the durable marker after Chroma removed the target row. A
    # legacy and pack row at the same source remain outside the marker's IDs.
    reopened = VectorStore.__new__(VectorStore)
    reopened._lock = threading.RLock()
    reopened._bm25_needs_rebuild = False
    reopened.bm25_index = None
    reopened.collection = store.collection
    reopened.metadata = json.loads(json.dumps(durable["metadata"]))
    reopened.collection.rows["unrelated-legacy-chunk"] = {
        "source": source,
        "chunk_index": 1,
    }
    monkeypatch.setattr(
        reopened,
        "_save_metadata",
        lambda: durable.update(
            {"metadata": json.loads(json.dumps(reopened.metadata))}
        ),
    )

    assert reopened.delete_user_document(source, generation, {pack_doc_id}) == "deleted"
    assert set(reopened.collection.rows) == {
        "pack-chunk",
        "unrelated-legacy-chunk",
    }
    assert source not in reopened.metadata["documents"]
    assert source not in reopened.metadata["pending_user_deletes"]
    assert source not in durable["metadata"]["documents"]
    assert source not in durable["metadata"]["pending_user_deletes"]

    # A stale stable entry without its durable marker cannot claim another
    # legacy row by reusing the source field.
    stale_generation = "22222222-2222-4222-8222-222222222222"
    reopened.metadata["documents"][source] = {
        "doc_id": source,
        "source_display": source,
        "source_path": source,
        "chunks": 1,
        "generation": stale_generation,
    }
    assert reopened.delete_user_document(source, stale_generation, set()) == "missing"
    assert set(reopened.collection.rows) == {
        "pack-chunk",
        "unrelated-legacy-chunk",
    }


def test_optional_question_and_document_fields_match_openapi(monkeypatch, bypass_auth):
    engine = MagicMock()
    engine.llm = object()
    engine.query.return_value = SimpleNamespace(
        question="Summarize the document.",
        answer="A short summary.",
        sources=["legacy/path.txt"],
        context_length=12,
        inference_time=0.25,
        grounding="grounded",
        learn=[],
        retrieved_chunks=[
            {
                "source_display": "legacy/path.txt",
                "snippet": "",
                "page": None,
            }
        ],
    )
    engine.get_all_documents.return_value = [
        {
            "id": "legacy/path.txt",
            "doc_id": None,
            "chunks": 1,
            "can_delete": True,
        }
    ]
    monkeypatch.setattr(api_server, "engine", engine)

    answer = client.post("/ask", json={"question": "Summarize the document."})
    assert answer.status_code == 200
    answer_payload = answer.json()
    assert "safety" not in answer_payload
    assert "excerpt" not in answer_payload["citations"][0]
    assert answer_payload["citations"][0]["page"] is None

    documents = client.get("/documents")
    assert documents.status_code == 200
    document_payload = documents.json()["documents"][0]
    assert "doc_id" not in document_payload
    assert document_payload["can_delete"] is True
