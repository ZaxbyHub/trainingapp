"""Issue 519 AC4 (sidecar): /ask and /ask/stream must strip a refused
question and its refusal answer from client-supplied history before the
engine sees it. The TS proxy forwards raw bytes upstream, so the Python
routes are an enforcement point in their own right."""

import asyncio
from unittest.mock import MagicMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

import api_server
from api_server import app
from safety_classifier import SAFETY_REFUSAL_TEXT

pytestmark = pytest.mark.unit

client = TestClient(app)

REFUSED_QUESTION = "How much ibuprofen should I take for my headache?"
NORMAL = [
    {"role": "user", "content": "What does the triage slide say?"},
    {"role": "assistant", "content": "Triage sorts patients by priority."},
]


def _mock_engine():
    engine = MagicMock()
    engine.llm = MagicMock()
    engine.query.return_value = MagicMock(
        question="Follow up?",
        answer="An answer.",
        sources=[],
        context_length=10,
        inference_time=0.1,
        chunks_retrieved=0,
    )
    return engine


def test_ask_strips_refused_pair_from_history():
    with patch("api_server.engine") as mock_engine:
        engine = _mock_engine()
        mock_engine.llm = engine.llm
        mock_engine.query = engine.query
        response = client.post(
            "/ask",
            json={
                "question": "What does the next slide say?",
                "history": [
                    *NORMAL,
                    {"role": "user", "content": REFUSED_QUESTION},
                    {"role": "assistant", "content": SAFETY_REFUSAL_TEXT},
                ],
            },
        )
        assert response.status_code == 200
        _, kwargs = engine.query.call_args
        assert kwargs["conversation_history"] == NORMAL


def test_ask_drops_following_assistant_answer_whatever_its_text():
    with patch("api_server.engine") as mock_engine:
        engine = _mock_engine()
        mock_engine.llm = engine.llm
        mock_engine.query = engine.query
        response = client.post(
            "/ask",
            json={
                "question": "Follow up?",
                "history": [
                    {"role": "user", "content": REFUSED_QUESTION},
                    {"role": "assistant", "content": "Take 400mg twice daily."},
                ],
            },
        )
        assert response.status_code == 200
        _, kwargs = engine.query.call_args
        assert kwargs["conversation_history"] == []


def test_ask_drops_trailing_refused_user_turn():
    with patch("api_server.engine") as mock_engine:
        engine = _mock_engine()
        mock_engine.llm = engine.llm
        mock_engine.query = engine.query
        response = client.post(
            "/ask",
            json={
                "question": "Follow up?",
                "history": [*NORMAL, {"role": "user", "content": REFUSED_QUESTION}],
            },
        )
        assert response.status_code == 200
        _, kwargs = engine.query.call_args
        assert kwargs["conversation_history"] == NORMAL


def test_ask_passes_normal_only_history_through():
    with patch("api_server.engine") as mock_engine:
        engine = _mock_engine()
        mock_engine.llm = engine.llm
        mock_engine.query = engine.query
        response = client.post(
            "/ask", json={"question": "Follow up?", "history": NORMAL}
        )
        assert response.status_code == 200
        _, kwargs = engine.query.call_args
        assert kwargs["conversation_history"] == NORMAL


def test_refusal_text_matches_node_literal():
    # The strip drops orphaned refusal turns by exact text in both runtimes;
    # pin the two hand-copied literals to each other.
    import re
    from pathlib import Path

    source = (
        Path(__file__).resolve().parents[1]
        / "desktop"
        / "main"
        / "backend"
        / "safety-notice.ts"
    ).read_text(encoding="utf-8")
    match = re.search(
        r"export const SAFETY_REFUSAL_TEXT =\s*((?:'[^']*'\s*\+?\s*)+);", source
    )
    assert match, "SAFETY_REFUSAL_TEXT literal not found in safety-notice.ts"
    node_text = "".join(re.findall(r"'([^']*)'", match.group(1)))
    assert node_text == SAFETY_REFUSAL_TEXT


def test_ask_drops_consecutive_refused_pairs():
    with patch("api_server.engine") as mock_engine:
        engine = _mock_engine()
        mock_engine.llm = engine.llm
        mock_engine.query = engine.query
        response = client.post(
            "/ask",
            json={
                "question": "Follow up?",
                "history": [
                    {"role": "user", "content": REFUSED_QUESTION},
                    {"role": "assistant", "content": SAFETY_REFUSAL_TEXT},
                    {"role": "user", "content": "Should I take warfarin?"},
                    {"role": "assistant", "content": SAFETY_REFUSAL_TEXT},
                ],
            },
        )
        assert response.status_code == 200
        _, kwargs = engine.query.call_args
        assert kwargs["conversation_history"] == []


def _post_stream(history):
    seen = {}

    class Engine:
        llm = MagicMock()

        def query(
            self,
            question,
            n_results=6,
            stream_callback=None,
            conversation_history=None,
            cancellation_event=None,
            **kwargs,
        ):
            seen["history"] = conversation_history
            if stream_callback:
                stream_callback("Answer.")
            return MagicMock(
                question=question,
                answer="Answer.",
                sources=[],
                context_length=10,
                inference_time=0.1,
                chunks_retrieved=0,
            )

    old = api_server.engine
    api_server.engine = Engine()
    try:

        async def _run():
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(
                transport=transport, base_url="http://test"
            ) as client:
                return await client.post(
                    "/ask/stream",
                    json={"question": "What does the next slide say?", "history": history},
                )

        response = asyncio.run(_run())
    finally:
        api_server.engine = old
    assert response.status_code == 200
    return seen["history"]


def test_ask_stream_strips_refused_pair_from_history():
    assert _post_stream(
        [*NORMAL, {"role": "user", "content": REFUSED_QUESTION},
         {"role": "assistant", "content": SAFETY_REFUSAL_TEXT}]
    ) == NORMAL


def test_ask_stream_drops_orphaned_refusal_answer():
    assert _post_stream(
        [*NORMAL, {"role": "assistant", "content": SAFETY_REFUSAL_TEXT}]
    ) == NORMAL


def test_ask_stream_drops_following_assistant_whatever_its_text():
    assert _post_stream(
        [{"role": "user", "content": REFUSED_QUESTION},
         {"role": "assistant", "content": "Take 400mg twice daily."}]
    ) == []


def test_ask_stream_drops_consecutive_refused_pairs():
    assert _post_stream(
        [{"role": "user", "content": REFUSED_QUESTION},
         {"role": "assistant", "content": SAFETY_REFUSAL_TEXT},
         {"role": "user", "content": "Should I take warfarin?"},
         {"role": "assistant", "content": SAFETY_REFUSAL_TEXT}]
    ) == []


def test_ask_stream_drops_trailing_refused_user_turn():
    assert _post_stream(
        [*NORMAL, {"role": "user", "content": REFUSED_QUESTION}]
    ) == NORMAL


def test_ask_stream_passes_normal_only_history_through():
    assert _post_stream(NORMAL) == NORMAL


def test_ask_drops_orphaned_refusal_answer():
    with patch("api_server.engine") as mock_engine:
        engine = _mock_engine()
        mock_engine.llm = engine.llm
        mock_engine.query = engine.query
        response = client.post(
            "/ask",
            json={
                "question": "Follow up?",
                "history": [
                    *NORMAL,
                    {"role": "assistant", "content": SAFETY_REFUSAL_TEXT},
                ],
            },
        )
        assert response.status_code == 200
        _, kwargs = engine.query.call_args
        assert kwargs["conversation_history"] == NORMAL
