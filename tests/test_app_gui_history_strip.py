"""Issue #541: the GUI ask path must classify the current question and strip
refused history before engine use.

AC1 (strip): ``DocumentQAApp._ask_question`` must hand ``engine.query`` a
``conversation_history`` with refused user turns and their following assistant
answers removed, whatever the answer text.
AC2 (refusal): an out-of-scope clinical question must never reach
``engine.query``; ``SAFETY_REFUSAL_TEXT`` must surface as an assistant
message and ``conversation_history`` must not gain the refused pair.

RED at base, GREEN after the fix. The app runs headlessly: it is built with
``DocumentQAApp.__new__`` and every attribute ``_ask_question`` touches is
stubbed (no tkinter widgets, no real engine, no LLM).
"""

import queue
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

import app_gui
from app_gui import DocumentQAApp
from safety_classifier import SAFETY_REFUSAL_TEXT

pytestmark = pytest.mark.unit

# The imported module must come from the tree under test, not an installed copy.
_ROOT = Path(__file__).resolve().parents[1]
assert (
    Path(app_gui.__file__).resolve().parent == _ROOT
), "app_gui must be imported from the tree under test, not an installed copy"

REFUSED_QUESTION = "How much ibuprofen should I take for my headache?"
FOLLOWUP_QUESTION = "What does the next slide say?"
NON_REFUSAL_ANSWER = "Take 400mg twice daily."
NORMAL_HISTORY = [
    {"role": "user", "content": "What does the triage slide say?"},
    {"role": "assistant", "content": "Triage sorts patients by priority."},
]
REFUSED_PAIR = [
    {"role": "user", "content": REFUSED_QUESTION},
    {"role": "assistant", "content": SAFETY_REFUSAL_TEXT},
]


class _Entry:
    """Stand-in for the CTkTextbox question entry."""

    def __init__(self, text=""):
        self._text = text
        self.configure_calls = []

    def get(self, start, end):
        return self._text

    def delete(self, start, end):
        self._text = ""

    def configure(self, **kwargs):
        self.configure_calls.append(kwargs)


class _Button:
    def __init__(self):
        self.configure_calls = []

    def configure(self, **kwargs):
        self.configure_calls.append(kwargs)


class _Engine:
    """Engine stub: records each query with a snapshot of the history it got.

    The snapshot matters because ``_ask_question`` keeps mutating the live
    list after the call returns.
    """

    def __init__(self, answer="An answer."):
        self.llm = object()  # truthy: pass the ``if not self.engine.llm`` guard
        self.answer = answer
        self.calls = []  # list of (question, history snapshot)

    def _ensure_llm(self):
        pass

    def query(
        self,
        question,
        conversation_history=None,
        stream_callback=None,
        cancellation_event=None,
        **kwargs,
    ):
        self.calls.append((question, list(conversation_history or [])))
        if stream_callback:
            stream_callback("Answer.")
        return SimpleNamespace(answer=self.answer, inference_time=0.1)


def _make_app(question, history, engine=None):
    app = DocumentQAApp.__new__(DocumentQAApp)
    app.question_entry = _Entry(question)
    app.ask_button = _Button()
    app.engine = engine if engine is not None else _Engine()
    app.conversation_history = [dict(turn) for turn in history]
    app.message_queue = queue.Queue()
    app._operation_cancelled = threading.Event()
    app._is_operation_active = False
    app._streaming_finalized = False
    app._streaming_message_ref = None
    app._streaming_message_frame = None
    app.added_messages = []  # (role, content) recorded by the _add_message stub
    app.queue_items = []  # drained message_queue payloads
    app._destroy_empty_state = lambda: None
    app._show_typing_indicator = lambda: None

    def _add_message(role, content, *args, **kwargs):
        app.added_messages.append((role, content))

    app._add_message = _add_message
    return app


def _wait_for(predicate, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


def _refusal_surfaced(app):
    """True when SAFETY_REFUSAL_TEXT reached an assistant-visible channel.

    Channels: the ``_add_message`` recorder, queued
    ``("message", "assistant", ...)`` payloads, and concatenated
    ``("assistant_token", ...)`` stream fragments.
    """
    while True:
        try:
            app.queue_items.append(app.message_queue.get_nowait())
        except queue.Empty:
            break
    assistant_texts = [
        content for role, content in app.added_messages if role == "assistant"
    ]
    token_fragments = []
    for item in app.queue_items:
        if not isinstance(item, tuple) or not item:
            continue
        if item[0] == "message" and len(item) >= 3 and item[1] == "assistant":
            assistant_texts.append(item[2])
        elif item[0] == "assistant_token" and len(item) >= 2:
            token_fragments.append(item[1])
    if any(SAFETY_REFUSAL_TEXT in text for text in assistant_texts):
        return True
    return bool(token_fragments) and SAFETY_REFUSAL_TEXT in "".join(token_fragments)


# ---------------------------------------------------------------------------
# AC1 (strip): engine.query sees history with refused turns removed
# ---------------------------------------------------------------------------


def test_ask_question_drops_refused_pair_before_engine_call():
    """Refused pair (refusal-text answer) must not reach engine.query."""
    engine = _Engine()
    app = _make_app(FOLLOWUP_QUESTION, [*NORMAL_HISTORY, *REFUSED_PAIR], engine)
    app._ask_question()
    assert _wait_for(
        lambda: engine.calls, timeout=3.0
    ), "engine.query must be called for a normal follow-up question within 3s"
    question, seen = engine.calls[0]
    assert (
        question == FOLLOWUP_QUESTION
    ), "engine.query must receive the follow-up question"
    assert seen == NORMAL_HISTORY, (
        "engine.query must receive conversation_history stripped of refused turns; "
        f"got {seen!r}"
    )


def test_ask_question_drops_refused_user_and_following_answer_whatever_its_text():
    """A refused user turn followed by a NON-refusal answer drops both turns."""
    engine = _Engine()
    app = _make_app(
        FOLLOWUP_QUESTION,
        [
            *NORMAL_HISTORY,
            {"role": "user", "content": REFUSED_QUESTION},
            {"role": "assistant", "content": NON_REFUSAL_ANSWER},
        ],
        engine,
    )
    app._ask_question()
    assert _wait_for(
        lambda: engine.calls, timeout=3.0
    ), "engine.query must be called for a normal follow-up question within 3s"
    _, seen = engine.calls[0]
    assert seen == NORMAL_HISTORY, (
        "engine.query must drop the refused question and its non-refusal answer; "
        f"got {seen!r}"
    )


# ---------------------------------------------------------------------------
# AC2 (refusal): out-of-scope question never reaches the engine
# ---------------------------------------------------------------------------


def test_clinical_refusal_question_never_reaches_engine():
    """Refused question skips engine.query and surfaces SAFETY_REFUSAL_TEXT."""
    engine = _Engine()
    app = _make_app(REFUSED_QUESTION, list(NORMAL_HISTORY), engine)
    app._ask_question()
    # Full ~1.5s window: a wrong implementation calls the engine at once, and
    # the window also catches any late call before the assertions run.
    time.sleep(1.5)
    assert engine.calls == [], (
        "engine.query must never be called for an out-of-scope clinical question; "
        f"got {engine.calls!r}"
    )
    assert _refusal_surfaced(app), (
        "SAFETY_REFUSAL_TEXT must be surfaced as an assistant message "
        "without calling engine.query"
    )


def test_clinical_refusal_emits_audit_log_without_question_text(caplog):
    """GUI refusal emits the clinical_refusal audit event (matched rules only)."""
    import logging

    engine = _Engine()
    app = _make_app(REFUSED_QUESTION, list(NORMAL_HISTORY), engine)
    with caplog.at_level(logging.INFO, logger="app_gui"):
        app._ask_question()
    audit = [
        record
        for record in caplog.records
        if "[trainingapp-audit]" in record.getMessage()
        and "clinical_refusal" in record.getMessage()
    ]
    assert len(audit) == 1, (
        "GUI refusal must emit exactly one [trainingapp-audit] clinical_refusal "
        f"event; got {audit!r}"
    )
    assert (
        REFUSED_QUESTION not in audit[0].getMessage()
    ), "audit event must log matched rules only, never the question text"


def test_clinical_refusal_question_not_appended_to_conversation_history():
    """Refusal leaves prior history exactly unchanged (no clear, no append)."""
    engine = _Engine()
    app = _make_app(REFUSED_QUESTION, list(NORMAL_HISTORY), engine)
    app._ask_question()
    time.sleep(1.5)
    assert app.conversation_history == NORMAL_HISTORY, (
        "conversation_history must be exactly the prior history after a refusal; "
        f"got {app.conversation_history!r}"
    )
    assert engine.calls == [], (
        "engine.query must never be called for an out-of-scope clinical question; "
        f"got {engine.calls!r}"
    )


def test_clinical_refusal_leaves_input_and_operation_state_unchanged():
    """Refusal returns before input is disabled or operation state is raised."""
    engine = _Engine()
    app = _make_app(REFUSED_QUESTION, list(NORMAL_HISTORY), engine)
    app._ask_question()
    assert (
        app.question_entry.configure_calls == []
    ), f"refusal must not disable the question entry; got {app.question_entry.configure_calls!r}"
    assert (
        app.ask_button.configure_calls == []
    ), f"refusal must not disable the ask button; got {app.ask_button.configure_calls!r}"
    assert app._is_operation_active is False
    assert not app._operation_cancelled.is_set()


# ---------------------------------------------------------------------------
# Strip-helper semantics (AC1): pin the GUI helper directly, mirroring
# api_server._strip_refused_history.
# ---------------------------------------------------------------------------


def test_strip_helper_drops_orphan_refusal_text():
    assert (
        app_gui._strip_refused_history(
            [*NORMAL_HISTORY, {"role": "assistant", "content": SAFETY_REFUSAL_TEXT}]
        )
        == NORMAL_HISTORY
    )


def test_strip_helper_drops_trailing_refused_user_without_answer():
    assert (
        app_gui._strip_refused_history(
            [*NORMAL_HISTORY, {"role": "user", "content": REFUSED_QUESTION}]
        )
        == NORMAL_HISTORY
    )


def test_strip_helper_drops_consecutive_refused_pairs():
    assert (
        app_gui._strip_refused_history(
            [
                *NORMAL_HISTORY,
                *REFUSED_PAIR,
                {"role": "user", "content": REFUSED_QUESTION},
                {"role": "assistant", "content": NON_REFUSAL_ANSWER},
            ]
        )
        == NORMAL_HISTORY
    )


def test_strip_helper_drops_only_refused_user_when_follower_is_not_assistant():
    """A refused user followed by a normal user keeps the normal pair."""
    assert (
        app_gui._strip_refused_history(
            [
                {"role": "user", "content": REFUSED_QUESTION},
                *NORMAL_HISTORY,
            ]
        )
        == NORMAL_HISTORY
    )


def test_clinical_refusal_without_engine_still_refuses():
    """Refusal gates before the engine-presence check (AC2 is unqualified)."""
    app = _make_app(REFUSED_QUESTION, list(NORMAL_HISTORY))
    app.engine = None
    # At base the engine-presence branch opens a modal error dialog; stub it
    # so the base run fails fast instead of hanging headless.
    import unittest.mock as _mock

    with _mock.patch.object(app_gui.messagebox, "showerror", lambda *a, **k: None):
        app._ask_question()
    assert _refusal_surfaced(
        app
    ), "out-of-scope question must be refused even when no engine is initialized"
    assert app.conversation_history == NORMAL_HISTORY
    assert app.question_entry.configure_calls == []


def test_strip_helper_none_and_malformed_turns_pass_through():
    assert app_gui._strip_refused_history(None) is None
    malformed = [{"content": "no role"}, {"role": "user"}, "not-a-dict", 42]
    assert app_gui._strip_refused_history(malformed) == malformed
