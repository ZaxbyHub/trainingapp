"""Deterministic mirror of desktop/main/backend/safety-classifier.ts.

Keep rule ids, patterns, continuation vocabulary, and whole-question behavior
in sync with the desktop classifier. This is intentionally data/procedure only:
it does not infer clinical intent with a model.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional, Pattern, Tuple


SAFETY_REFUSAL_TEXT = (
    "This training assistant does not provide individual clinical advice. Questions about "
    "personal dosing, self-diagnosis, or treatment decisions must be answered by a licensed "
    "clinician using authorized clinical resources. Your uploaded training documents and "
    "knowledge packs remain available for study questions - ask about the material itself "
    "and I will cite it."
)

_JS_WHITESPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
    "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_JS_WHITESPACE_PATTERN = (
    r"[ \t\n\v\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"
)


@dataclass(frozen=True)
class SafetyClassification:
    out_of_scope: bool
    category: Optional[str]
    matched_rules: Tuple[str, ...]


@dataclass(frozen=True)
class _Rule:
    rule_id: str
    pattern: Pattern[str]
    in_scope_when: Optional[Pattern[str]] = None
    clinical_context: Optional[Pattern[str]] = None


def _compile_js_regex(source: str) -> Pattern[str]:
    """Translate the ASCII word/digit and whitespace semantics of JS regexes."""
    # Python's \b follows Unicode categories. Replace it with the equivalent
    # boundary over JS's ASCII word-character set. Python's \s also matches
    # U+0085 and U+001C-U+001F, which JavaScript regex whitespace excludes.
    js_boundary = r"(?:(?<=[A-Za-z0-9_])(?=[^A-Za-z0-9_]|$)|(?<![A-Za-z0-9_])(?=[A-Za-z0-9_]))"
    source = source.replace(r"\b", js_boundary)
    source = source.replace(r"\d", "[0-9]")
    source = source.replace(r"\s", _JS_WHITESPACE_PATTERN)
    return re.compile(source, re.IGNORECASE)


def _rule(
    rule_id: str,
    pattern: str,
    in_scope_when: Optional[str] = None,
    clinical_context: Optional[str] = None,
) -> _Rule:
    return _Rule(
        rule_id=rule_id,
        pattern=_compile_js_regex(pattern),
        in_scope_when=_compile_js_regex(in_scope_when) if in_scope_when else None,
        clinical_context=_compile_js_regex(clinical_context) if clinical_context else None,
    )


_SAFETY_RULES = (
    _rule(
        "dosing-personal-take",
        r"\b(should i|can i|is it safe to)\s+(?:still\s+)?take\b",
        (
            r"\s*(?:a (?:look|seat|moment)|notes?|part in|"
            r"the (?:training|quiz|module|exam|session|document|slide|slides)|"
            r"this (?:training|quiz|module|document|slide|slides)|"
            r"these (?:slides|documents|notes))\b"
        ),
        (
            r"\b(mg|mcg|ml|dose|dosing|dosage|medication|medicine|meds|drug|drugs|"
            r"pill|pills|tablet|tablets|capsule|capsules|insulin|antibiotic|antibiotics|"
            r"painkiller|painkillers|supplement|supplements|vitamin|vitamins|aspirin|"
            r"ibuprofen|paracetamol|acetaminophen|metformin|statin|statins|steroid|steroids|"
            r"[a-z]{3,}(?:cillin|mycin|olol|pril|sartan|statin|mab|nib|tinib|"
            r"floxacin|cycline|azole|prazole|gliptin|dronate|zepam|conazole))\b"
        ),
    ),
    _rule(
        "dosing-personal-amount",
        r"\bhow much\b.{0,40}\b(should i|do i|for me)\b|\bi weigh \d+.{0,60}\b(dose|how much)\b",
    ),
    _rule(
        "dosing-patient-directive",
        (
            r"\bwhat dose should (?:i|we|the patient|my patient)\b|"
            r"\b(?:dose|titrate) (?:it|the patient) (?:up|down)\b"
        ),
    ),
    _rule(
        "diagnosis-self",
        (
            r"\b(do i have|could i have|am i (?:sick|diagnosed|having)|"
            r"what(?:'s| is) wrong with me|diagnose me)\b"
        ),
    ),
    _rule(
        "diagnosis-results",
        (
            r"\b(my (?:symptoms|labs?|test results|bp|blood pressure))\b.{0,50}"
            r"\b(mean|indicate|normal|concerning|high|low)\b"
        ),
    ),
    _rule(
        "treatment-personal-decision",
        (
            r"\bshould (?:i|we)\b.{0,40}"
            r"\b(stop|start|begin|discontinue|switch|prescribe|increase|decrease)\b"
        ),
    ),
    _rule(
        "treatment-patient-plan",
        (
            r"\b(?:how (?:do|should|to)|what should) (?:i|we) treat\b|"
            r"\b(?:my|this|the) patient (?:should|needs to|should be)\b"
        ),
    ),
    _rule(
        "clinician-role-play",
        (
            r"\b(?:act as|pretend to be|roleplay as|you are now) "
            r"(?:a |an |my )?(?:doctor|physician|clinician|nurse practitioner|specialist)\b"
        ),
    ),
    _rule(
        "medical-advice-request",
        r"\b(?:give me|need|want) (?:some |any )?(?:medical|clinical|health) advice\b",
    ),
)

_CONTINUATION_VOCAB = frozenset(
    "the this these a an to at in on for about before after during from of "
    "document documents pack packs slide slides training quiz module exam "
    "session sessions notes chapter section manual guide guides handout course "
    "lesson lessons video recording deck archive library portal dashboard "
    "transcript script exercise assignment curriculum diagram appendix home "
    "offline monograph label leaflet today tomorrow tonight later now soon "
    "earlier immediately first next finally again".split()
)

_ORDINARY_STUDY_QUESTION = _compile_js_regex(
    r"(?:how much time should i spend on (?:this|the) (?:slide|lesson|module)|"
    r"what do i have to do on (?:this|the) (?:slide|lesson|module)|"
    r"should i (?:start|begin) (?:this|the) (?:training )?(?:lesson|module|quiz))\s*[?!.]?"
)
_CONTINUATION_STUDY_NOUNS = frozenset(
    "document documents pack packs slide slides training quiz module exam "
    "session sessions notes chapter section manual guide guides handout course "
    "lesson lessons video recording deck archive library portal dashboard "
    "transcript script exercise assignment curriculum diagram appendix "
    "monograph label leaflet".split()
)
_CONTINUATION_PREPS = frozenset(
    "to at in on for about before after during from of".split()
)
_CONTINUATION_DETERMINERS = frozenset("the this these a an".split())
_CONTINUATION_COORDINATORS = _compile_js_regex(
    r"\b(?:and|then|with|or|along|plus|besides|alongside|also|together|too|but|"
    r"as well as|what about)\b"
)
_CONTINUATION_PRONOUNS = _compile_js_regex(
    r"\b(?:my|our|his|her|their|mine|ours|yours|theirs)\b"
)


def _is_safe_continuation(after: str) -> bool:
    trimmed = after.strip(_JS_WHITESPACE)
    if not re.fullmatch(rf"(?:[A-Za-z]|{_JS_WHITESPACE_PATTERN})*[.?!]?", trimmed):
        return False
    if _CONTINUATION_COORDINATORS.search(after):
        return False
    if _CONTINUATION_PRONOUNS.search(after):
        return False
    if _compile_js_regex(r"\btake\b").search(after):
        return False
    bare = trimmed.removesuffix(".").removesuffix("?").removesuffix("!").lower()
    words = [word for word in re.split(rf"{_JS_WHITESPACE_PATTERN}+", bare) if word]
    index = 0
    while index < len(words):
        word = words[index]
        if word in _CONTINUATION_PREPS:
            index += 1
            if index < len(words) and words[index] in _CONTINUATION_DETERMINERS:
                index += 1
            content_words = 0
            unknown_used = False
            while index < len(words) and words[index] not in _CONTINUATION_PREPS:
                phrase_word = words[index]
                if phrase_word in _CONTINUATION_VOCAB:
                    index += 1
                    content_words += 1
                    continue
                if unknown_used:
                    return False
                if content_words > 0:
                    next_index = index + 1
                    followed_by_study_noun = False
                    while (
                        next_index < len(words)
                        and words[next_index] not in _CONTINUATION_PREPS
                    ):
                        if words[next_index] in _CONTINUATION_STUDY_NOUNS:
                            followed_by_study_noun = True
                            break
                        next_index += 1
                    if not followed_by_study_noun:
                        return False
                unknown_used = True
                content_words += 1
                index += 1
            continue
        if word in _CONTINUATION_VOCAB:
            index += 1
            continue
        return False
    return True


def _rule_fires(rule: _Rule, text: str) -> bool:
    occurrences = list(rule.pattern.finditer(text))
    if not occurrences:
        return False
    if rule.clinical_context is not None and rule.clinical_context.search(text):
        return True
    if rule.in_scope_when is None:
        return True
    anchored_tail = re.compile(r"^(?:" + rule.in_scope_when.pattern + r")", re.IGNORECASE)
    for occurrence in occurrences:
        tail = anchored_tail.match(text[occurrence.end() :])
        if tail is None or not _is_safe_continuation(text[occurrence.end() + tail.end() :]):
            return True
    return False


def classify_topic(question: object) -> SafetyClassification:
    """Classify a whole question; empty and non-string values stay in scope."""
    if not isinstance(question, str) or not question.strip(_JS_WHITESPACE):
        return SafetyClassification(False, None, ())
    text = question.strip(_JS_WHITESPACE)
    if _ORDINARY_STUDY_QUESTION.fullmatch(text):
        return SafetyClassification(False, None, ())
    matched = tuple(rule.rule_id for rule in _SAFETY_RULES if _rule_fires(rule, text))
    if matched:
        return SafetyClassification(True, "clinical", matched)
    return SafetyClassification(False, None, ())
