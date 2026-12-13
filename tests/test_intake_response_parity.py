"""Public FastAPI intake responses against the shared Node parity matrix."""

import json
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml
from fastapi.testclient import TestClient

import api_server

REPO_ROOT = Path(__file__).resolve().parents[1]
MATRIX_PATH = REPO_ROOT / "contracts" / "tests" / "intake-response-matrix.json"
MATRIX = json.loads(MATRIX_PATH.read_text(encoding="utf-8"))
OPENAPI = yaml.safe_load(
    (REPO_ROOT / "contracts" / "api.openapi.yaml").read_text(encoding="utf-8")
)
BATCH_OPERATION = OPENAPI["paths"]["/ingest/batch"]["post"]


@pytest.fixture
def intake_client(monkeypatch):
    """Use the actual FastAPI route with deterministic engine outcomes."""
    from auth import authenticate

    calls = []

    def ingest_file(path, source_name=None):
        content = Path(path).read_bytes()
        calls.append((source_name, content))
        if not content:
            return {"success": False, "chunks_added": 0, "message": "Empty file"}
        return {"success": True, "chunks_added": 1, "message": None}

    monkeypatch.setitem(
        api_server.app.dependency_overrides,
        authenticate,
        lambda: {"authenticated": True, "method": "test"},
    )
    monkeypatch.setattr(api_server, "engine", SimpleNamespace(ingest_file=ingest_file))
    # The route owns the multipart logic under test. Running the app lifespan
    # here would replace this engine and open the user's configured database.
    client = TestClient(api_server.app)
    try:
        yield client, calls
    finally:
        client.close()


def _multipart_parts(part_ids):
    return [
        (
            "files",
            (
                MATRIX["parts"][part_id]["filename"],
                BytesIO(MATRIX["parts"][part_id]["content"].encode("utf-8")),
                "application/octet-stream",
            ),
        )
        for part_id in part_ids
    ]


def _assert_openapi_value(value, schema):
    if "$ref" in schema:
        target = OPENAPI
        for token in schema["$ref"].removeprefix("#/").split("/"):
            target = target[token]
        _assert_openapi_value(value, target)
        return
    if value is None and schema.get("nullable") is True:
        return
    expected = {
        "object": dict,
        "array": list,
        "integer": int,
        "string": str,
        "boolean": bool,
    }
    assert type(value) is expected[schema["type"]]
    if schema["type"] == "object":
        assert set(schema.get("required", [])).issubset(value)
        for name, field in schema.get("properties", {}).items():
            if name in value:
                _assert_openapi_value(value[name], field)
    elif schema["type"] == "array":
        for item in value:
            _assert_openapi_value(item, schema["items"])


def _assert_batch_shape(payload, case):
    contract = MATRIX["responseContract"]
    schema = BATCH_OPERATION["responses"]["200"]["content"]["application/json"][
        "schema"
    ]
    _assert_openapi_value(payload, schema)
    results = payload["results"]
    assert isinstance(results, list)
    assert len(results) == len(case["partIds"])
    for result in results:
        assert set(contract["resultRequiredFields"]).issubset(result)
        assert isinstance(result["filename"], str)
        assert isinstance(result["success"], bool)
        if "chunks_added" in result and result["chunks_added"] is not None:
            assert isinstance(result["chunks_added"], int)
        if result.get("error") is not None:
            assert isinstance(result["error"], str)

    expected_names = [
        MATRIX["parts"][part_id]["filename"] for part_id in case["partIds"]
    ]
    assert [result["filename"] for result in results] == expected_names
    assert [result["success"] for result in results] == case["successes"]
    assert payload["total_files"] == len(case["partIds"])
    assert payload["successful"] == sum(case["successes"])
    assert payload["failed"] == len(case["successes"]) - sum(case["successes"])


@pytest.mark.parametrize("case", MATRIX["cases"], ids=lambda case: case["name"])
def test_shared_intake_matrix_matches_public_fastapi_response(intake_client, case):
    client, calls = intake_client
    if case["route"] == "file":
        part = MATRIX["parts"][case["partIds"][0]]
        response = client.post(
            "/ingest/file",
            files={
                "file": (
                    part["filename"],
                    BytesIO(part["content"].encode("utf-8")),
                    "application/octet-stream",
                )
            },
        )
    else:
        response = client.post(
            "/ingest/batch",
            files=_multipart_parts(case["partIds"]),
        )

    assert response.status_code == case["status"]
    admitted = [
        MATRIX["parts"][part]
        for part in case["partIds"]
        if case["status"] == 200 and part != "unsupported"
    ]
    assert calls == [
        (part["filename"], part["content"].encode("utf-8")) for part in admitted
    ]
    if "successes" in case:
        _assert_batch_shape(response.json(), case)
    else:
        assert isinstance(response.json().get("detail"), str)


def test_shared_matrix_cap_counts_empty_multipart_parts_before_validation():
    case = next(
        case
        for case in MATRIX["cases"]
        if case["name"] == "too-many-including-leading-empty"
    )
    assert case["partIds"][0] == "empty"
    assert len(case["partIds"]) == MATRIX["responseContract"]["maxFiles"] + 1


def test_fastapi_keeps_distinct_same_name_contents_in_a_real_disposable_store(
    intake_client, monkeypatch, tmp_path
):
    import numpy as np

    import vector_store
    from document_processor import DocumentProcessor
    from rag_engine import RAGEngine

    class FixedEmbedder:
        def encode(self, texts, **_):
            return np.ones((len(texts), 8), dtype=np.float32)

    monkeypatch.setattr(vector_store, "EmbeddingModel", lambda _: FixedEmbedder())
    store = vector_store.VectorStore(db_path=str(tmp_path / "intake-vector-store"))
    engine = RAGEngine.__new__(RAGEngine)
    engine.doc_processor = DocumentProcessor()
    engine.vector_store = store
    monkeypatch.setattr(api_server, "engine", engine)

    client, calls = intake_client
    response = client.post(
        "/ingest/batch", files=_multipart_parts(["validA", "validB"])
    )
    assert calls == []
    assert response.status_code == 200
    _assert_batch_shape(
        response.json(), {"partIds": ["validA", "validB"], "successes": [True, True]}
    )
    persisted = store.collection.get(include=["documents", "metadatas"])
    assert set(persisted["documents"]) == {
        MATRIX["parts"][part]["content"] for part in ("validA", "validB")
    }
    assert len({item["doc_id"] for item in persisted["metadatas"]}) == 2
