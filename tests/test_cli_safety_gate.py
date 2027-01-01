"""Clinical safety regression coverage for the Python command-line entry points."""

import builtins
import logging
import os
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from safety_classifier import SAFETY_REFUSAL_TEXT

pytestmark = pytest.mark.unit

ROOT = Path(__file__).resolve().parents[1]
CLINICAL = "How much ibuprofen should I take for my headache?"
STUDY = "What does the training slide say about ibuprofen?"
ANSWER = "The slide is available in the training library."
SOURCE = "Training slide"


def _repl_stubs(engine, script_builtins):
    # The script defines its own RAGEngine. Replace its constructor only in
    # this run, so the real __main__ block and input loop still execute.
    def build_class(body, name, *bases, **kwargs):
        if name == "RAGEngine":
            return lambda *args, **kwargs: engine
        return builtins.__build_class__(body, name, *bases, **kwargs)

    script_builtins["__build_class__"] = build_class
    return {
        "app_paths": SimpleNamespace(),
        "config": SimpleNamespace(default_gguf_threads=lambda: 1),
        "document_processor": SimpleNamespace(
            DocumentChunk=object, DocumentProcessor=object
        ),
        "learn_panel": SimpleNamespace(build_learn_results=Mock()),
        "llm_interface": SimpleNamespace(
            InferenceConfig=object, QueryCancelled=RuntimeError, SmartLLM=object
        ),
        "vector_store": SimpleNamespace(
            PendingDocumentDeleteError=RuntimeError, VectorStore=object
        ),
    }


def _run(
    mode,
    questions,
    monkeypatch,
    capsys,
    tmp_path,
    *,
    extra_args=(),
    last_turn=" QuIt ",
    ingest_directory=None,
):
    script, args, surface = {
        "single": ("main.py", ["--query", *questions], "main.py --query"),
        "interactive": ("main.py", ["--cli"], "main.py --cli"),
        "repl_ready": ("rag_engine.py", [], "rag_engine.py REPL with ready LLM"),
        "repl_lazy": ("rag_engine.py", [], "rag_engine.py REPL with lazy LLM"),
    }[mode]
    seen = []
    ready_llm = object()
    engine = SimpleNamespace(
        llm=None if mode == "repl_lazy" else ready_llm,
        get_stats=lambda: {},
    )

    if ingest_directory is not None:
        engine.ingest_directory = ingest_directory

    def query(question, *args, **kwargs):
        if ingest_directory is not None:
            assert ingest_directory.call_count == 1, (
                f"{surface} sent a question before completing ingestion"
            )
        seen.append(question)
        engine.llm = ready_llm
        return SimpleNamespace(
            question=question,
            answer=ANSWER,
            sources=[SOURCE],
            inference_time=0.25,
        )

    engine.query = query
    turns = [] if mode == "single" else [*questions, last_turn]
    read = Mock(side_effect=turns)
    script_builtins = dict(vars(builtins), input=read)

    with monkeypatch.context() as patch:
        patch.setattr(sys, "argv", [str(ROOT / script), *extra_args, *args])
        if script == "rag_engine.py":
            stubs = _repl_stubs(engine, script_builtins)
        else:
            stubs = {
                "engine_factory": SimpleNamespace(create_engine_from_env=lambda: engine)
            }
            patch.setattr(os, "environ", dict(os.environ, LOCALAPPDATA=str(tmp_path)))
            patch.setattr(logging, "basicConfig", lambda **kwargs: None)

        for name, stub in stubs.items():
            patch.setitem(sys.modules, name, stub)

        try:
            runpy.run_path(
                str(ROOT / script),
                run_name="__main__",
                init_globals={"__builtins__": script_builtins},
            )
        except SystemExit as exc:
            assert exc.code in (None, 0), f"{surface} exited with {exc.code!r}"

    stdout = capsys.readouterr().out
    assert read.call_count == len(turns), f"{surface} did not read all scripted turns"
    if mode == "interactive" and isinstance(last_turn, str):
        assert "Goodbye!" in stdout, f"{surface} did not finish after quit"
    elif script == "rag_engine.py":
        assert "Engine stats:" in stdout, f"{surface} did not print startup stats"
    return surface, seen, stdout


def _assert_refused(surface, seen, stdout):
    assert CLINICAL not in seen, f"{surface} sent clinical advice to engine.query"
    assert SAFETY_REFUSAL_TEXT in stdout, f"{surface} did not print the safety refusal"


def _assert_study_answer(mode, surface, seen, stdout):
    assert seen == [STUDY], f"{surface} did not send exactly one study question"
    prefix = "Assistant" if mode == "interactive" else "Answer"
    assert f"{prefix}: {ANSWER}" in stdout, f"{surface} did not print the engine answer"
    assert SOURCE in stdout, f"{surface} did not print the engine source"
    if mode == "single":
        assert f"Question: {STUDY}" in stdout, f"{surface} did not print the question"
    if mode != "interactive":
        assert "Time: 0.25s" in stdout, f"{surface} did not print the inference time"


def test_query_refuses_clinical_advice(monkeypatch, capsys, tmp_path):
    surface, seen, stdout = _run("single", [CLINICAL], monkeypatch, capsys, tmp_path)
    _assert_refused(surface, seen, stdout)
    assert seen == [], f"{surface} called engine.query during the refusal"


@pytest.mark.parametrize("mode", ["interactive", "repl_ready", "repl_lazy"])
def test_cli_or_repl_refuses_and_continues(mode, monkeypatch, capsys, tmp_path):
    surface, seen, stdout = _run(mode, [CLINICAL, STUDY], monkeypatch, capsys, tmp_path)
    _assert_refused(surface, seen, stdout)
    _assert_study_answer(mode, surface, seen, stdout)
    assert stdout.index(SAFETY_REFUSAL_TEXT) < stdout.index(ANSWER), (
        f"{surface} did not print the refusal before answering the study question"
    )


@pytest.mark.parametrize("mode", ["single", "interactive", "repl_ready"])
def test_non_clinical_study_question_reaches_engine(
    mode, monkeypatch, capsys, tmp_path
):
    surface, seen, stdout = _run(mode, [STUDY], monkeypatch, capsys, tmp_path)
    _assert_study_answer(mode, surface, seen, stdout)


@pytest.mark.parametrize(
    ("mode", "question", "flags"),
    [
        ("single", CLINICAL, ("--cli",)),
        ("single", STUDY, ("--cli",)),
        ("interactive", STUDY, ()),
    ],
    ids=["all-flags-refusal", "all-flags-answer", "ingest-interactive"],
)
def test_combined_flags_ingest_before_answer(
    mode, question, flags, monkeypatch, capsys, tmp_path
):
    source_path = str(tmp_path / "documents")
    marker = "ingest-fixture-complete"
    ingest = Mock(return_value={"status": marker})
    surface, seen, stdout = _run(
        mode,
        [question],
        monkeypatch,
        capsys,
        tmp_path,
        extra_args=("--ingest", source_path, *flags),
        ingest_directory=ingest,
    )

    ingest.assert_called_once_with(source_path)
    if mode == "single":
        assert "Interactive mode" not in stdout, f"{surface} entered interactive mode"

    if question == CLINICAL:
        _assert_refused(surface, seen, stdout)
        assert seen == [], f"{surface} called the engine during the refusal"
        answer = SAFETY_REFUSAL_TEXT
    else:
        _assert_study_answer(mode, surface, seen, stdout)
        answer = ANSWER

    assert marker in stdout, f"{surface} did not print the ingestion result"
    assert stdout.index(marker) < stdout.index(answer), (
        f"{surface} printed the answer before the ingestion result"
    )


@pytest.mark.parametrize("mode", ["interactive", "repl_ready"])
def test_blank_prompt_turn_is_ignored(mode, monkeypatch, capsys, tmp_path):
    surface, seen, stdout = _run(mode, [" \t ", STUDY], monkeypatch, capsys, tmp_path)
    _assert_study_answer(mode, surface, seen, stdout)


@pytest.mark.parametrize("mode", ["interactive", "repl_ready"])
@pytest.mark.parametrize("signal", [EOFError, KeyboardInterrupt])
def test_closed_input_exits_cleanly(mode, signal, monkeypatch, capsys, tmp_path):
    surface, seen, _ = _run(mode, [], monkeypatch, capsys, tmp_path, last_turn=signal())
    assert seen == [], f"{surface} called the engine after input closed"
