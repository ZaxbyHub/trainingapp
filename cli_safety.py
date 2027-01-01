"""Shared refusal handling for the Python terminal entry points."""

import json
import logging

from safety_classifier import classify_topic

logger = logging.getLogger(__name__)


def should_refuse(question: str) -> bool:
    """Audit only the classification when a terminal question is refused."""
    classification = classify_topic(question)
    if not classification.out_of_scope:
        return False

    # The standalone REPL does not configure application logging. Keep its
    # fallback local to this logger so other modules do not start logging.
    if not logger.hasHandlers():
        logger.addHandler(logging.StreamHandler())
        logger.setLevel(logging.INFO)

    logger.info(
        "[trainingapp-audit] %s",
        json.dumps(
            {
                "event": "clinical_refusal",
                "category": "clinical",
                "matchedRules": list(classification.matched_rules),
            },
            separators=(",", ":"),
        ),
    )
    return True
