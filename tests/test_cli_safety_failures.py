"""Failure regressions for terminal queries and lazy model initialization."""

import builtins
import logging
import os
import runpy
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from safety_classifier import SAFETY_REFUSAL_TEXT
from tests.test_cli_safety_gate import CLINICAL, ROOT, STUDY, _repl_stubs

pytestmark = pytest.mark.unit


def _run_script(script, args, script_builtins, stubs, monkeypatch):
    path = str(ROOT / script)
    with monkeypatch.context() as patch:
        patch.setattr(sys, "argv", [path, *args])
        for name, stub in stubs.items():
            patch.setitem(sys.modules, name, stub)
        runpy.run_path(
            path,
            run_name="__main__",
            init_globals={"__builtins__": script_builtins},
        )


@pytest.mark.parametrize("signal", [EOFError, KeyboardInterrupt])
def test_cli_query_failure(signal, monkeypatch, tmp_path, capsys):
    error = signal("query interrupted")
    engine = SimpleNamespace(query=Mock(side_effect=error))
    read = Mock(side_effect=[STUDY])
    script_builtins = dict(vars(builtins), input=read)
    stubs = {"engine_factory": SimpleNamespace(create_engine_from_env=lambda: engine)}
    monkeypatch.setattr(os, "environ", dict(os.environ, LOCALAPPDATA=str(tmp_path)))
    monkeypatch.setattr(logging, "basicConfig", lambda **kwargs: None)

    def run():
        _run_script("main.py", ["--cli"], script_builtins, stubs, monkeypatch)

    if signal is EOFError:
        with pytest.raises(EOFError) as raised:
            run()
        assert raised.value is error
    else:
        try:
            run()
        except KeyboardInterrupt:
            pytest.fail("Ctrl-C during a query escaped the interactive loop")
        assert "Goodbye!" in capsys.readouterr().out

    engine.query.assert_called_once_with(STUDY)
    assert read.call_count == 1


def _run_repl(engine, read, monkeypatch):
    script_builtins = dict(vars(builtins), input=read)
    stubs = _repl_stubs(engine, script_builtins)
    _run_script("rag_engine.py", [], script_builtins, stubs, monkeypatch)


def test_lazy_repl_refuses_then_reports_initialization_error(monkeypatch, capsys):
    engine = SimpleNamespace(llm=None, llm_init_error=None, get_stats=lambda: {})
    read = Mock(side_effect=[CLINICAL, STUDY])
    error = RuntimeError("LLM not initialized: test backend unavailable")

    def fail_startup(question):
        assert engine.llm is None
        engine.llm_init_error = "test backend unavailable"
        raise error

    engine.query = Mock(side_effect=fail_startup)
    with pytest.raises(SystemExit) as raised:
        _run_repl(engine, read, monkeypatch)

    assert raised.value.code == 1
    engine.query.assert_called_once_with(STUDY)
    assert read.call_count == 2
    stdout, stderr = capsys.readouterr()
    assert SAFETY_REFUSAL_TEXT in stdout
    assert stderr == f"{error}\n"


@pytest.mark.parametrize(
    ("initialized", "init_error"),
    [(False, None), (True, "stale initialization error")],
    ids=["without-init-error", "ready-with-stale-error"],
)
def test_repl_propagates_unrelated_runtime_error(
    initialized, init_error, monkeypatch, capsys
):
    error = RuntimeError("retrieval backend failed")
    engine = SimpleNamespace(
        llm=object() if initialized else None,
        llm_init_error=init_error,
        get_stats=lambda: {},
        query=Mock(side_effect=error),
    )
    read = Mock(side_effect=[STUDY])

    with pytest.raises(RuntimeError) as raised:
        _run_repl(engine, read, monkeypatch)

    assert raised.value is error
    engine.query.assert_called_once_with(STUDY)
    assert read.call_count == 1
    assert capsys.readouterr().err == ""
