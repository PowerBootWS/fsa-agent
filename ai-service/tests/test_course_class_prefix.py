"""
Plan 2 Task 4: a Fourth Class course lesson (C4A/C4B) scopes the tutor's
library search to its own course. Before this, _class_prefix returned None for
'C4A-…' and search_library ran unscoped across every paper.
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from agents.orchestrator import _class_prefix  # noqa: E402


@pytest.mark.parametrize('lesson_id,want', [
    ('C4A-3-2', 'C4A'),
    ('c4b-1-1', 'C4B'),
    ('C4A', 'C4A'),
    (' C4A-1-1', 'C4A'),
    ('2B1-1-1', '2'),
    ('4A-1-1', '4'),
    ('12', None),
    ('C4C-1-1', None),
])
def test_class_prefix(lesson_id, want):
    assert _class_prefix(lesson_id) == want


def test_course_prefix_does_not_overlap_exam_prep():
    # search_library filters lesson_code LIKE prefix || '%'.
    assert not 'C4A-1-1'.startswith(_class_prefix('4A-1-1'))
    assert not '4A-1-1'.startswith(_class_prefix('C4A-1-1'))
