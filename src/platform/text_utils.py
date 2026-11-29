"""
Awingi NLP Platform — Shared Ge'ez & Bilingual Text Normalization Utilities
Ensures consistent NFKC normalization, Ge'ez punctuation cleanup, and token counting
across manual ingestion, reviewer edits, and dataset exports.
"""

import re
import unicodedata

# Ethiopic punctuation symbols trimmed from token edges during word counting
ETHIOPIC_PUNCT_RE = re.compile(r"^[።፣፤፥፧፨፡.,!?;:\"'()\[\]]+|[።፣፤፥፧፨፡.,!?;:\"'()\[\]]+$")
WORD_SPLIT_RE = re.compile(r"[\s\u1361]+")  # ASCII whitespace + Ethiopic wordspace (፡)
MULTI_ETHIOPIC_PUNCT_RE = re.compile(r"([።፣፤፥፧])\1+")
SPACE_BEFORE_ETHIOPIC_PUNCT_RE = re.compile(r"\s+([።፣፤፥፧])")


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
    and the Ge'ez wordspace separator (፡, U+1361).
    """
    if not text:
        return 0
    tokens = []
    for raw_tok in WORD_SPLIT_RE.split(text.strip()):
        trimmed = ETHIOPIC_PUNCT_RE.sub("", raw_tok)
        if trimmed:
            tokens.append(trimmed)
    return len(tokens)
