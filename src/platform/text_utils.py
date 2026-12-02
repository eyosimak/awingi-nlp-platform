"""
Awingi NLP Platform — Shared Ge'ez & Bilingual Text Normalization Utilities
Ensures consistent NFKC normalization, Ge'ez punctuation cleanup, and token counting
across manual ingestion, reviewer edits, and dataset exports.
"""

import hashlib
import re
import unicodedata
from typing import Dict, List

# Ethiopic punctuation symbols trimmed from token edges during word counting
ETHIOPIC_PUNCT_RE = re.compile(r"^[።፣፤፥፧፨፡.,!?;:\"'()\[\]{}]+|[።፣፤፥፧፨፡.,!?;:\"'()\[\]{}]+$")
WORD_SPLIT_RE = re.compile(r"[\s\u1361]+")  # ASCII whitespace + Ethiopic wordspace (፡)
MULTI_ETHIOPIC_PUNCT_RE = re.compile(r"([።፣፤፥፧])\1+")
SPACE_BEFORE_ETHIOPIC_PUNCT_RE = re.compile(r"\s+([።፣፤፥፧])")

# Ethiopic fidels distinctive to Awngi/Awingi orthography (absent in standard Amharic)
AWINGI_DISTINCT_FIDEL_RE = re.compile(r"[\u1318-\u131F\u1248-\u1256]")

# High-precision closed-class Amharic copulas, auxiliaries, and discourse connectors
AMHARIC_FUNCTION_MARKERS = frozenset({
    "ነው",
    "ናት",
    "ናቸው",
    "ነበር",
    "ነበሩ",
    "ይሆናል",
    "ይችላል",
    "አለበት",
    "የለም",
    "አይደለም",
    "ሆኖም",
    "ስለሆነ",
    "ስለዚህ",
    "እንዲሁም",
    "በተጨማሪም",
    "ምክንያቱም",
    "ለምሳሌ",
    "ሲሆን",
    "ከሆነ",
    "በመሆኑ",
    "ይህንን",
    "ያለው",
    "የሚል",
    "የሚባል",
    "የተባለ",
    "ነገር",
    "ማለት",
    "ወይም",
})


def normalize_awingi_text(text: str) -> str:
    """Apply Unicode NFKC normalization and collapse redundant whitespace."""
    if not text:
        return ""
    normalized = unicodedata.normalize("NFKC", text)
    return " ".join(normalized.split())


def clean_manual_geez_line(line: str, orthography_standard: str = "geez_official") -> str:
    """
    Normalize a manual input line and clean stray Ge'ez punctuation noise
    while preserving authentic Ethiopic Awingi characters (including ጝ, ቕ, ኽ, ፅ).
    """
    cleaned = normalize_awingi_text(line)
    if orthography_standard == "geez_official" and cleaned:
        cleaned = SPACE_BEFORE_ETHIOPIC_PUNCT_RE.sub(r"\1", cleaned)
        cleaned = MULTI_ETHIOPIC_PUNCT_RE.sub(r"\1", cleaned)
    return cleaned.strip()


def count_awingi_words(text: str) -> int:
    """
    Count tokens in Awingi text, splitting on both standard whitespace
    and the Ge'ez wordspace separator (፡, U+1361), ignoring isolated punctuation.
    """
    if not text:
        return 0
    count = 0
    for raw_tok in WORD_SPLIT_RE.split(text.strip()):
        trimmed = ETHIOPIC_PUNCT_RE.sub("", raw_tok)
        if trimmed and any(ch.isalnum() for ch in trimmed):
            count += 1
    return count


def compute_text_hash(text: str) -> str:
    """
    Compute deterministic SHA-256 hash of canonical NFKC-normalized lowercase text
    for fast B-tree indexed duplicate checks.
    """
    canonical = normalize_awingi_text(text).lower()
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def detect_amharic_contamination(text: str) -> Dict[str, object]:
    """
    Non-destructively classify whether a Ge'ez sentence contains unambiguous
    Amharic explanatory markers without discarding valid Awingi sentences.
    """
    if not text:
        return {"classification": "awingi_clean", "markers": [], "has_awingi_fidel": False}

    has_awingi_fidel = bool(AWINGI_DISTINCT_FIDEL_RE.search(text))
    matched: List[str] = []
    seen = set()
    for raw_tok in WORD_SPLIT_RE.split(text.strip()):
        tok = ETHIOPIC_PUNCT_RE.sub("", raw_tok)
        if tok in AMHARIC_FUNCTION_MARKERS and tok not in seen:
            seen.add(tok)
            matched.append(tok)

    if len(matched) >= 2:
        return {
            "classification": "mixed_example" if has_awingi_fidel else "suspect_amharic",
            "markers": matched,
            "has_awingi_fidel": has_awingi_fidel,
        }

    return {"classification": "awingi_clean", "markers": matched, "has_awingi_fidel": has_awingi_fidel}
