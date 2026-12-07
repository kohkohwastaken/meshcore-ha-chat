"""Server spam matching agrees with the panel's (same cases run in vitest)."""
import json
from pathlib import Path

import pytest

from custom_components.meshcore_chat.spam_filter import is_spam

CASES = json.loads((Path(__file__).parents[2] / "fixtures" / "spam_cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_matches_panel(case):
    assert is_spam(case["settings"], case["target"]) is case["spam"]
