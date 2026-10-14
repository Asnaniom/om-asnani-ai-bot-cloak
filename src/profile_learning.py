"""Write one immutable, profile-scoped generated-answer event per question."""
import json
import logging
import os
import uuid
from datetime import datetime, timezone
from pathlib import Path

log = logging.getLogger(__name__)


def record_generated_answer(directory, profile, question, answer, outcome):
    if not directory or not profile.get('id'):
        return
    event = {
        'id': str(uuid.uuid4()),
        'profile_id': profile['id'],
        'profile_updated_at': profile.get('updated_at'),
        'profile_answer_revision': profile.get('answer_revision'),
        'meeting_id': profile.get('run_meeting_id'),
        'created_at': datetime.now(timezone.utc).isoformat(),
        'question': question[:2000],
        'answer': answer[:4000],
        'delivery': outcome,
        'source': 'llm_fallback',
    }
    try:
        folder = Path(directory)
        folder.mkdir(parents=True, exist_ok=True)
        filename = folder / (event['id'] + '.json')
        temporary = folder / (event['id'] + '.tmp')
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as file:
            json.dump(event, file, ensure_ascii=False)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, filename)
    except Exception:
        log.exception('Could not save generated answer for profile review')
