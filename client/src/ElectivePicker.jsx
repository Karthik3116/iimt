import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, GraduationCap } from 'lucide-react';
import './elective.css';

export function ElectiveButton({ choice, onClick, slot = false, disabled }) {
  return (
    <button type="button" onClick={onClick} className="elective-toggle" aria-haspopup="dialog" disabled={disabled}>
      <span>{slot ? 'ELECTIVE' : 'Elective'}{choice && ' · ' + choice.code + ' · Group ' + choice.group}</span>
      <ChevronDown size={17} />
    </button>
  );
}

export default function ElectivePicker({ courses, choice, prompt, onSave, onClose }) {
  const dialog = useRef(null);
  const [code, setCode] = useState(choice?.code || '');
  const [group, setGroup] = useState(choice?.group || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const slot = prompt.slot;
  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);

  const submit = async event => {
    event.preventDefault();
    if (!code || !group || saving) return;
    setSaving(true);
    setError('');
    try {
      await onSave({ code, group });
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to save your elective. Please try again.');
      setSaving(false);
    }
  };
  return (
    <dialog ref={dialog} className="elective-dialog" aria-labelledby="elective-heading"
      onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
      <form onSubmit={submit}>
        <div className="elective-eyebrow"><GraduationCap size={18} />Term III · 3 credits</div>
        <h2 id="elective-heading">Choose your elective</h2>
        <p>{prompt.fetch ? 'Set your default to continue fetching attendance.' : 'Choose your registered course and group for the timetable and attendance.'}</p>
        {slot && <div className="elective-scheduled">
          <strong>{slot.time}</strong>
          {slot.options.map(c => <button type="button" key={c.subject + c.group} disabled={saving}
            onClick={() => { setCode(c.subject); setGroup(c.group); }}>
            {c.subject} · Group {c.group} · {c.prof}
          </button>)}
        </div>}
        <fieldset disabled={saving}>
          <legend>Course</legend>
          {courses.map(course => (
            <label key={course.code} className="elective-course">
              <input type="radio" name="elective" checked={code === course.code} onChange={() => setCode(course.code)} />
              <span><strong>{course.code}</strong> {course.name}</span>
              {code === course.code && <Check size={16} />}
            </label>
          ))}
        </fieldset>
        <fieldset disabled={saving}>
          <legend>Elective group</legend>
          <div className="elective-groups">
            {['A', 'B'].map(g => <label key={g}>
              <input type="radio" name="elective-group" checked={group === g} onChange={() => setGroup(g)} />
              Group {g}
            </label>)}
          </div>
          <p>Your regular section stays the same.</p>
        </fieldset>
        {error && <p className="elective-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn-cancel" disabled={saving} onClick={onClose}>{prompt.initial ? 'Later' : 'Cancel'}</button>
          <button type="submit" className="btn-submit" disabled={saving || !group || !code}>
            {saving ? 'Saving…' : prompt.fetch ? 'Set default & fetch' : 'Set as default'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
