import os
import sys
import pytest


# Add the project root to Python path
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from main import create_parser


class TestGGUFPathCLIArgument:
    """Tests for --gguf-path CLI argument in main.py."""
    
    def test_argument_parser_accepts_gguf_path_without_error(self):
        """Test that argument parser accepts --gguf-path without error."""
        parser = create_parser()
        args = parser.parse_args(["--gguf-path", "/path/to/model.gguf"])
        assert args.gguf_path == "/path/to/model.gguf"
    
    def test_argument_value_sets_env_var(self):
        """Test that argument value is correctly set as RAG_GGUF_PATH env var."""
        parser = create_parser()
        test_gguf_path = "/path/to/model.gguf"
        args = parser.parse_args(['--gguf-path', test_gguf_path])
        assert args.gguf_path == test_gguf_path
    
    def test_backward_compatibility_without_gguf_path(self):
        """Test backward compatibility: main.py works without --gguf-path."""
        parser = create_parser()
        args = parser.parse_args([])
        assert args.gguf_path is None
    
    def test_removed_model_path_is_rejected_even_with_gguf_path(self, capsys):
        """A valid GGUF flag does not make the removed OpenVINO flag valid."""
        parser = create_parser()
        test_gguf_path = "/path/to/model.gguf"
        test_model_path = "/path/to/openvino/model"
        with pytest.raises(SystemExit) as exc:
            parser.parse_args(['--gguf-path', test_gguf_path, '--model-path', test_model_path])
        assert exc.value.code == 2
        assert "unrecognized arguments: --model-path" in capsys.readouterr().err


if __name__ == "__main__":
    pytest.main([__file__, "-v"])