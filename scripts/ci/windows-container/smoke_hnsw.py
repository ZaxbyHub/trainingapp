"""Exercise the native extension under the final test user and interpreter."""

import getpass
import sys
from importlib.metadata import version

import hnswlib
import numpy as np


def smoke():
    if version("chroma-hnswlib") != "0.7.3":
        raise RuntimeError("Unexpected chroma-hnswlib version")
    points = np.array([[1, 2], [3, 4]], dtype=np.float32)
    index = hnswlib.Index(space="l2", dim=2)
    index.init_index(max_elements=2)
    index.add_items(points, np.array([17, 42]))
    labels, distances = index.knn_query(points[::-1].copy(), k=1)
    np.testing.assert_array_equal(labels, [[42], [17]])
    np.testing.assert_array_equal(distances, [[0], [0]])
    print(f"HNSW insert/query OK: {hnswlib.__file__}")


if __name__ == "__main__":
    if getpass.getuser() != "ContainerUser":
        raise RuntimeError("Expected ContainerUser")
    if sys.version_info[:2] == (3, 12) and sys.version_info.micro != 10:
        raise RuntimeError("HNSW builder requires a matching 3.12.10 image")
    smoke()
