"""Focused coverage for Python pack upload lifetime and filename policy."""

import asyncio
import io
import threading
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, UploadFile

import api_server


def test_non_zip_pack_upload_is_rejected(monkeypatch):
    monkeypatch.setattr(api_server, "_require_pack_manager", lambda: object())
    upload = UploadFile(filename="pack.json", file=io.BytesIO(b"{}"))

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(api_server.install_pack(file=upload, auth={}))

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "pack install accepts .zip archives only"


def test_cancelled_extraction_keeps_upload_open_and_cleans_staging(
    monkeypatch, tmp_path
):
    extraction_started = threading.Event()
    resume_extraction = threading.Event()
    staged_dir = tmp_path / "staged-pack"
    installs = []

    class PackManager:
        def install(self, path):
            installs.append(path)
            raise AssertionError("install must be skipped after cancellation")

    def extract(upload_file, filename):
        assert filename == "pack.zip"
        extraction_started.set()
        assert resume_extraction.wait(timeout=5)
        assert not upload_file.closed
        upload_file.seek(0)
        assert upload_file.read(1) == b"p"
        staged_dir.mkdir()
        return staged_dir

    manager = PackManager()
    monkeypatch.setattr(api_server, "_require_pack_manager", lambda: manager)
    monkeypatch.setattr(api_server, "_upload_size", lambda upload: 7)
    monkeypatch.setattr(api_server, "_extract_pack_zip", extract)
    upload = UploadFile(filename="pack.zip", file=io.BytesIO(b"payload"))

    async def cancel_during_extraction():
        request = asyncio.create_task(
            api_server.install_pack(file=upload, auth={})
        )
        try:
            started = await asyncio.to_thread(extraction_started.wait, 5)
            assert started, "extraction worker did not start"

            request.cancel()
            await asyncio.sleep(0)
            assert not request.done(), "handler returned before its worker stopped"
            assert not upload.file.closed

            request.cancel()
            await asyncio.sleep(0)
            assert not request.done(), "a repeated cancel released the upload"
        finally:
            resume_extraction.set()
            if not request.done():
                try:
                    await request
                except asyncio.CancelledError:
                    pass

        with pytest.raises(asyncio.CancelledError):
            await request

    asyncio.run(cancel_during_extraction())

    assert installs == []
    assert not staged_dir.exists()


def test_cancelled_install_waits_for_worker_before_staging_cleanup(
    monkeypatch, tmp_path
):
    install_started = threading.Event()
    resume_install = threading.Event()
    staged_dir = tmp_path / "staged-pack"

    class PackManager:
        def install(self, path):
            assert path == staged_dir
            install_started.set()
            assert resume_install.wait(timeout=5)
            return SimpleNamespace(
                pack_id="pack",
                version="1.0.0",
                docs_installed=1,
                chunks_added=1,
                superseded=[],
                warnings=[],
            )

    def extract(_upload_file, _filename):
        staged_dir.mkdir()
        return staged_dir

    monkeypatch.setattr(api_server, "_require_pack_manager", lambda: PackManager())
    monkeypatch.setattr(api_server, "_upload_size", lambda upload: 7)
    monkeypatch.setattr(api_server, "_extract_pack_zip", extract)
    upload = UploadFile(filename="pack.zip", file=io.BytesIO(b"payload"))

    async def cancel_during_install():
        request = asyncio.create_task(
            api_server.install_pack(file=upload, auth={})
        )
        try:
            started = await asyncio.to_thread(install_started.wait, 5)
            assert started, "install worker did not start"

            request.cancel()
            await asyncio.sleep(0)
            assert not request.done(), "handler returned before install stopped"
            assert staged_dir.exists(), "staging was removed while install was running"
        finally:
            resume_install.set()
            if not request.done():
                try:
                    await request
                except asyncio.CancelledError:
                    pass

        with pytest.raises(asyncio.CancelledError):
            await request

    asyncio.run(cancel_during_install())

    assert not staged_dir.exists()
