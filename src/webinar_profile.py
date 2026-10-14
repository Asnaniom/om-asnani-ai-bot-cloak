"""Local retrieval from one webinar profile; no network or model calls."""
import json
import re
from pathlib import Path

STOP = set('what is are a an the how does do can you please explain me tell about of in to and it this that difference between vs versus'.split())
TIME_CUE = re.compile(r'(?m)^\s*(\d{1,2}:)?(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}[^\n]*$')

def normalize(text):
    return ' '.join(re.findall(r'\w+', text.lower()))

def tokens(text):
    return set(normalize(text).split()) - STOP

def cue_seconds(match):
    return int((match.group(1) or '0:')[:-1])*3600 + int(match.group(2))*60 + int(match.group(3))

class WebinarProfile:
    def __init__(self, path):
        self.data = json.loads(Path(path).read_text()) if path else {}

    def _sources(self):
        text = self.data.get('session_knowledge', self.data.get('knowledge', ''))
        sources = self.data.get('sources') or []
        if not sources:
            return [('transcript', text)] if text else []
        markers = []
        for source in sources:
            name = source.get('name', '')
            m = re.search(r'(?m)^' + re.escape(name) + r'\s*$', text)
            if m:
                markers.append((m.start(), m.end(), name))
        markers.sort()
        result = [('notes', text[:markers[0][0]])] if markers and text[:markers[0][0]].strip() else []
        for i, (_, end, name) in enumerate(markers):
            body = text[end:markers[i+1][0] if i+1 < len(markers) else len(text)].strip()
            kind = 'chat' if 'chat' in name.lower() else 'transcript' if ('transcript' in name.lower() or re.search(r'\.(vtt|srt)$', name, re.I)) else 'notes'
            result.append((kind, body))
        return result or [('notes', text)]

    def _cues(self):
        cues = []
        for kind, body in self._sources():
            if kind != 'transcript':
                continue
            matches = list(TIME_CUE.finditer(body))
            for i, m in enumerate(matches):
                segment = body[m.end():matches[i+1].start() if i+1 < len(matches) else len(body)]
                lines = [line.strip() for line in segment.splitlines() if line.strip() and line.strip() != 'WEBVTT' and not line.strip().isdigit()]
                if lines:
                    cues.append((cue_seconds(m), ' '.join(lines)))
        return sorted(cues)

    def search(self, question, *, elapsed_seconds=None):
        """Return (direct answer, fallback context) for this profile only."""
        q = normalize(question)
        for faq in self.data.get('faqs', []):
            if normalize(faq['question']) == q:
                return faq['answer'], ''
        for answer in self.data.get('approved_answers', []):
            if any(normalize(alias) == q for alias in answer.get('aliases', [])):
                return answer['answer'], ''
        cues = self._cues()
        recent = bool(re.search(r'\b(what(?: is|s)? (?:he|she|they|speaker|host) (?:talking|speaking) about|what(?: is|s)? (?:being )?discussed|current topic|right now)\b', q))
        covered = bool(re.search(r'\b(covered so far|what(?: has|s| was| is)? (?:been )?covered|topics covered|session about)\b', q))
        if recent or covered:
            if elapsed_seconds is None:
                return 'I need the recording playback start time to match this question to the right part of the session.', ''
            if not cues:
                return 'I do not have a timestamped transcript for this recording yet.', ''
            end = max(0, elapsed_seconds)
            window = [c for c in cues if (end-120 <= c[0] <= end if recent else c[0] <= end)]
            if not window:
                return 'I do not have transcript speech for that part of the recording.', ''
            selected = window[::max(1, (len(window)+7)//8)][:8] if recent else window[::max(1, (len(window)+5)//6)][:6]
            label = 'Excerpts from the last two minutes:' if recent else 'Selected excerpts from the session so far:'
            return label + ' ' + ' '.join(f'[{s//3600}:{s//60%60:02}:{s%60:02}] {t}' for s,t in selected)[:1200], ''

        wanted = tokens(question)
        transcript = '\n\n'.join(body for kind, body in self._sources() if kind == 'transcript')
        definition = re.match(r'^(?:what is|what are|define)\s+(.+?)(?:\?)?$', q)
        if definition and transcript:
            subject = tokens(definition.group(1))
            if subject:
                clean = TIME_CUE.sub('', transcript)
                clean = re.sub(r'(?m)^\s*(?:WEBVTT|\d+)\s*$', '', clean)
                sentences = re.split(r'(?<=[.!?])\s+|\n+', clean)
                candidates = []
                for sentence in sentences:
                    sentence = sentence.strip()
                    if '?' in sentence or re.match(r'(?i)^\s*(participant|attendee|chat)\s*:', sentence):
                        continue
                    words = tokens(sentence)
                    if not (subject <= words and 5 <= len(sentence.split()) <= 45):
                        continue
                    if re.search(r'(?i)\b(is|are|means|refers to|stands for)\b', sentence):
                        candidates.append(sentence)
                if len(candidates) == 1:
                    return candidates[0], ''
        chunks = []
        for kind, body in self._sources():
            if kind == 'chat':
                continue
            for paragraph in (p.strip() for p in re.split(r'\n\s*\n', body) if p.strip()):
                chunks.extend(paragraph[i:i+1400] for i in range(0,len(paragraph),1200))
        ranked = sorted(((len(wanted & tokens(p))/max(1,len(wanted)),p) for p in chunks),reverse=True)
        return None, '\n\n'.join(p for score,p in ranked[:3] if score >= .3)
