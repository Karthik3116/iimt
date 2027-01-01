import { useState, useEffect } from 'react';
import { ClipboardCheck, AlertCircle, RefreshCw, ChevronUp, ChevronDown } from 'lucide-react';
import CredentialForm from './CredentialForm';
import { absenceInfo } from './absenceLimits';
import { trackEvent } from './config';
import './attendance.css';

const OLT_URL = 'https://olt.iimtrichy.ac.in/SubjectAttendance';

const selectStyle = {
  padding: '8px 12px', borderRadius: '8px', border: '1px solid #ddd', background: '#fff',
  color: '#333', fontSize: '0.9rem', fontWeight: 600, outline: 'none', cursor: 'pointer'
};

const mutedText = { color: '#666', fontSize: '0.9rem', marginBottom: '1.5rem' };

function AttendanceError({ message }) {
  if (!message) return null;
  return (
    <div role="alert" style={{
      background: '#fff1f0', color: '#93241f', padding: '12px', margin: '12px 0',
      borderRadius: '8px', display: 'flex', alignItems: 'flex-start', gap: '8px',
      overflowWrap: 'anywhere', textAlign: 'left', fontSize: '0.9rem'
    }}>
      <AlertCircle size={18} style={{ flexShrink: 0 }} />
      <div>
        {message}
        <a href={OLT_URL} target="_blank" rel="noopener noreferrer"
          style={{ display: 'block', marginTop: 6, color: 'inherit' }}>
          Open attendance in OLT
        </a>
      </div>
    </div>
  );
}

// Simulated progress: OLT sends no real progress, so the bar eases
// towards 95% and only finishes when the data actually arrives.
const STAGES = [
  { at: 0, text: 'Knocking on OLT’s door…' },
  { at: 25, text: 'Looking for your classes…' },
  { at: 55, text: 'Counting your attendance…' },
  { at: 80, text: 'Putting it all together…' }
];

// safe-mode excludes jokes flagged as offensive and the Dark category
const JOKE_URL = 'https://v2.jokeapi.dev/joke/Programming,Misc,Pun?safe-mode&amount=10';

// Shown until the API responds, or if it fails
const FALLBACK_JOKES = [
  'Why do programmers prefer dark mode? Because light attracts bugs.',
  'I would tell you a UDP joke, but you might not get it.',
  'Why did the student eat his homework? The teacher said it was a piece of cake.'
];

function useJokes() {
  const [jokes, setJokes] = useState(FALLBACK_JOKES);

  useEffect(() => {
    const controller = new AbortController();
    fetch(JOKE_URL, { signal: controller.signal })
      .then(res => (res.ok ? res.json() : Promise.reject(res.status)))
      .then(data => {
        const list = (data.jokes || []).map(j =>
          j.type === 'single' ? j.joke : `${j.setup}\n${j.delivery}`
        );
        if (list.length) setJokes(list);
      })
      .catch(() => {}); // keep the fallback jokes
    return () => controller.abort();
  }, []);

  return jokes;
}

function AttendanceLoading() {
  const [progress, setProgress] = useState(6);
  const [ticks, setTicks] = useState(0);
  const jokes = useJokes();

  useEffect(() => {
    const timer = setInterval(() => {
      setTicks(t => t + 1);
      // Fast at first, slower near the end
      setProgress(p => p + (95 - p) * 0.035);
    }, 250);
    return () => clearInterval(timer);
  }, []);

  const seconds = ticks / 4;
  const stage = [...STAGES].reverse().find(s => progress >= s.at).text;
  // Move to the next joke every 5 seconds
  const joke = jokes[Math.floor(seconds / 11) % jokes.length];

  return (
    <div role="status" style={{ maxWidth: 360, margin: '3rem auto', padding: '0 16px', textAlign: 'center' }}>
      <style>{`
        .att-icon { animation: att-float 2.4s ease-in-out infinite; }
        .att-fill { transition: width .25s linear; }
        @keyframes att-float { 50% { transform: translateY(-8px); } }
        @media (prefers-reduced-motion: reduce) {
          .att-icon { animation: none; }
          .att-fill { transition: none; }
        }
      `}</style>

      <ClipboardCheck className="att-icon" size={44} color="var(--accent-gold)" />

      <h3 style={{ margin: '14px 0' }}>{stage}</h3>

      <div aria-hidden="true" style={{ height: 10, borderRadius: 999, background: 'rgba(154,160,166,0.2)', overflow: 'hidden' }}>
        <div className="att-fill" style={{ width: `${progress}%`, height: '100%', borderRadius: 999, background: 'var(--accent-gold)' }} />
      </div>

      <p aria-live="off" style={{ marginTop: 14, fontSize: '0.9rem', minHeight: '6em', whiteSpace: 'pre-line' }}>
        {joke}
      </p>

      {seconds >= 25 && (
        <p style={{ fontSize: '0.85rem' }}>
          Still waiting for OLT to return your attendance…
        </p>
      )}
    </div>
  );
}

function AttendanceTab({
  hasOltCreds,
  oltCheckFailed,
  retryOltCheck,
  showCredsForm,
  setShowCredsForm,
  saveCredentials,
  attendanceData,
  setAttendanceData,
  attendanceError,
  attendanceFetchedSection,
  startsOn,
  isFetchingAttendance,
  fetchAttendance,
  expandedSubject,
  setExpandedSubject,
  term,
  setTerm,
  electiveButton,
  section,
  setSettingsSectionDraft,
  setShowSettingsModal
}) {
  const errorNotice = <AttendanceError message={attendanceError} />;

  if (typeof hasOltCreds !== 'boolean') {
    return (
      <div className="empty-state" role="status">
        <p>{oltCheckFailed ? 'Could not check your OLT account.' : 'Checking your OLT account…'}</p>
        {oltCheckFailed && <button className="btn-submit" onClick={retryOltCheck}>Try again</button>}
      </div>
    );
  }

  if (hasOltCreds === false || showCredsForm) {
    return (
      <CredentialForm
        onSubmit={saveCredentials}
        onCancel={() => {
          setShowCredsForm(false);
          trackEvent('action', 'cancel_creds_form');
        }}
        hasCreds={hasOltCreds}
      />
    );
  }

  if (!attendanceData && !isFetchingAttendance) {
    return (
      <div className="empty-state">
        <ClipboardCheck size={48} color="var(--accent-gold)" style={{ opacity: 0.5, marginBottom: '1rem' }} />
        <h3>View Your Attendance</h3>
        {errorNotice}
        <p>Sync your live attendance directly from the OLT portal.</p>

        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '15px', marginTop: '1.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{ fontSize: '0.9rem', fontWeight: 600 }}>Term:</span>
            <select
              value={term}
              onChange={(e) => {
                setTerm(e.target.value);
                trackEvent('action', 'change_term', { to: e.target.value });
              }}
              style={selectStyle}
            >
              <option value="Term-I">Term-I</option>
              <option value="Term-II">Term-II</option>
              <option value="Term-III">Term-III</option>
            </select>
          </div>

          {term === 'Term-III' && electiveButton}
          <div>
            <button className="btn-submit" onClick={fetchAttendance}>Fetch Now</button>
            <button
              className="btn-cancel"
              onClick={() => {
                setShowCredsForm(true);
                trackEvent('button_click', 'update_creds');
              }}
              style={{ marginLeft: '10px' }}
            >
              Update Credentials
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (isFetchingAttendance) return <AttendanceLoading />;

  let overallAttended = 0;
  let overallTotal = 0;

  const subjects = Object.values(attendanceData);
  subjects.forEach(sub => {
    if (sub.notStarted || sub.timedOut || sub.unmatched || sub.unreadable) return;
    overallAttended += sub.attended;
    overallTotal += sub.total;
  });

  const overallPercentage =
    overallTotal > 0 ? ((overallAttended / overallTotal) * 100).toFixed(1) : 0;

  const allPending = subjects.length > 0 && subjects.every(sub =>
    sub.notStarted === true && !sub.total && !sub.classes?.length
  );
  const timedOut = subjects.filter(sub => sub.timedOut).length;
  const unreadable = subjects.some(sub => sub.unreadable);
  const sectionMismatch = attendanceFetchedSection && attendanceFetchedSection !== section;

  if (!allPending && !timedOut && !unreadable && overallTotal === 0) {
    return (
      <div className="attendance-container">
        <div className="creds-card mismatch-card">
          {errorNotice}
          <AlertCircle size={40} color="var(--accent-gold)" style={{ marginBottom: '1rem' }} />
          <h3>No Attendance Records Found</h3>

          {sectionMismatch ? (
            <p style={mutedText}>
              We fetched attendance for <strong>Section {attendanceFetchedSection}</strong>, but you're
              currently browsing <strong>Section {section}</strong>. Attendance is always fetched for your
              actual class section. If that's still {attendanceFetchedSection}, switch the timetable
              section back below. Otherwise, your OLT credentials may need updating.
            </p>
          ) : (
            <p style={mutedText}>
              We couldn't match your roll number in Section {attendanceFetchedSection || section}'s
              attendance records for {term}. This can happen if you recently browsed a different timetable
              section, selected a term with no scheduled classes, or if your saved OLT credentials have changed.
            </p>
          )}

          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', justifyContent: 'center' }}>
            {sectionMismatch && (
              <button
                className="btn-submit"
                onClick={() => {
                  setSettingsSectionDraft(attendanceFetchedSection);
                  setShowSettingsModal(true);
                  trackEvent('action', 'fix_section_mismatch');
                }}
              >
                Switch back to Section {attendanceFetchedSection}
              </button>
            )}
            <button className="btn-cancel" onClick={() => setAttendanceData(null)}>Go Back</button>
            <button className="btn-cancel" onClick={() => setShowCredsForm(true)}>Update Credentials</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="attendance-container attendance-results">
      <header className="attendance-heading">
        <h2 className="view-title">Attendance Overview</h2>
        <div className="attendance-filters">
          <select
            aria-label="Attendance term"
            value={term}
            onChange={(e) => {
              setTerm(e.target.value);
              setAttendanceData(null);
              trackEvent('action', 'change_term', { to: e.target.value });
            }}
            style={{ ...selectStyle, padding: '7px 12px', fontSize: '0.85rem' }}
            disabled={isFetchingAttendance}
          >
            <option value="Term-I">Term-I</option>
            <option value="Term-II">Term-II</option>
            <option value="Term-III">Term-III</option>
          </select>
          {term === 'Term-III' && electiveButton}
        </div>
        <button type="button" onClick={fetchAttendance} className="nav-btn">
          <RefreshCw size={14} />
          Sync
        </button>
      </header>

      {errorNotice}
      {attendanceError && (
        <button className="btn-cancel" onClick={() => setShowCredsForm(true)}>Update Credentials</button>
      )}

      {timedOut > 0 && (
        <div className="attendance-summary-card" role="status" style={{ gap: 14, padding: '1.2rem' }}>
          <AlertCircle size={26} color="var(--accent-gold)" style={{ flexShrink: 0 }} />
          <div style={{ flex: 1 }}>
            <strong>{timedOut} {timedOut === 1 ? 'subject' : 'subjects'} timed out</strong>
            <p style={{ margin: '6px 0 0', color: '#ddd', fontSize: '0.88rem', lineHeight: 1.5 }}>
              {overallTotal > 0 && 'Totals include only the classes that loaded. '}Tap Sync to try again.
            </p>
          </div>
        </div>
      )}

      {unreadable && <AttendanceError message="Some OLT reports had an unfamiliar format. Those subjects are excluded from the totals." />}

      {allPending ? (
        <div className="attendance-summary-card" role="status" style={{ justifyContent: 'start', gap: 14, padding: '1.2rem' }}>
          <ClipboardCheck size={30} color="var(--accent-gold)" style={{ flexShrink: 0 }} />
          <div>
            <strong>
              {startsOn
                ? `Term III starts on ${new Date(startsOn).toLocaleDateString('en-IN', {
                    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata'
                  })}`
                : 'No attendance published yet'}
            </strong>
            <p style={{ margin: '6px 0 0', color: '#ddd', fontSize: '0.88rem', lineHeight: 1.5 }}>
              Tap Sync once your instructors publish attendance on OLT.
            </p>
          </div>
        </div>
      ) : overallTotal > 0 && (
        <div className="attendance-summary-card">
          <div className="summary-stat">
            <div className="value">{overallAttended} / {overallTotal}</div>
            <div className="label">Total Classes</div>
          </div>
          <div className="summary-stat">
            <div className="value" style={{ color: overallPercentage < 80 ? '#ff4d4f' : '#4caf50' }}>
              {overallPercentage}%
            </div>
            <div className="label">Overall Avg</div>
          </div>
        </div>
      )}

      <p className="absence-key">
        <strong>Absent / allowed</strong> shows missed 90-minute sessions against the limit
        for exceptional absences before a grade penalty.
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        {Object.entries(attendanceData || {}).map(([subject, data]) => {
          const isExp = expandedSubject === subject;
          const noClasses = data.notStarted || data.unreadable || data.timedOut || data.unmatched || !data.total;
          const absence = absenceInfo(subject, data);
          const pct = parseFloat(data.percentage) || 0;

          return (
            <div key={subject} className="subject-card">
              <button
                type="button"
                aria-expanded={isExp}
                className="subject-header"
                onClick={() => {
                  setExpandedSubject(isExp ? null : subject);
                  trackEvent('action', isExp ? 'collapse_attendance' : 'expand_attendance');
                }}
              >
                <span className="subject-title">
                  {subject}
                  {absence && (
                    <small>{absence.credits} {absence.credits === 1 ? 'credit' : 'credits'}</small>
                  )}
                </span>

                <span className="subject-stats">
                  {noClasses ? (
                    <span style={{
                      color: '#535a63', fontWeight: 'bold', fontSize: '0.85rem', whiteSpace: 'nowrap',
                      background: 'rgba(154,160,166,0.15)', padding: '4px 10px', borderRadius: '999px'
                    }}>
                      {data.timedOut ? 'Timed out' : data.unmatched ? 'No match'
                        : data.unreadable ? 'Check OLT' : 'Not published'}
                    </span>
                  ) : (
                    <>
                      <strong>{data.attended}/{data.total} present</strong>
                      <span className="progress-bar">
                        <span className="progress-fill" style={{ width: `${pct}%` }} />
                      </span>
                      <strong>{pct}%</strong>
                    </>
                  )}
                </span>
                {absence && (
                  <span className={`absence-status ${absence.state}`}>
                    <strong className="absence-badge"
                      aria-label={`${absence.missed ?? 'Unknown'} absent, ${absence.limit} allowed`}>
                      {absence.missed ?? '—'}/{absence.limit}
                    </strong>
                    <span>{absence.state === 'over' ? 'Over limit' : absence.state === 'limit' ? 'At limit'
                      : absence.state === 'warning' ? 'One left' : 'Absent / allowed'}</span>
                  </span>
                )}
                {isExp ? <ChevronUp size={16} color="#666" /> : <ChevronDown size={16} color="#666" />}
              </button>

              <div className={`class-list ${isExp ? 'expanded' : ''}`} aria-hidden={!isExp}>
                {(data.classes || []).map((cls, cIdx) => (
                  <div key={cIdx} className="class-row">
                    <span style={{ width: '40px' }}>{cls.class}</span>
                    <span style={{ flex: 1 }}>{cls.date}</span>
                    <span style={{ flex: 1 }}>{cls.time}</span>
                    <span className={`status-badge status-${cls.status.toLowerCase()}`}>{cls.status}</span>
                  </div>
                ))}

                {(data.classes || []).length === 0 && (
                  <div style={{ textAlign: 'center', color: '#888', padding: '10px' }}>
                    {data.timedOut ? 'OLT took too long. Tap Sync to try again.'
                      : data.unreadable ? 'Check this subject directly in OLT.'
                      : data.unmatched ? 'Your roll number was not listed for this subject.'
                        : noClasses ? 'No attendance published for this subject yet.' : 'No records found.'}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default AttendanceTab;

// import { useState, useEffect } from 'react';
// import { ClipboardCheck, AlertCircle, RefreshCw, ChevronUp, ChevronDown } from 'lucide-react';
// import CredentialForm from './CredentialForm';
// import { trackEvent } from './config';

// function AttendanceError({ message }) {
//   if (!message) return null;
//   return (
//     <div role="alert" style={{
//       background: '#fff1f0', color: '#93241f', padding: '12px', margin: '12px 0',
//       borderRadius: '8px', display: 'flex', alignItems: 'flex-start', gap: '8px',
//       overflowWrap: 'anywhere', textAlign: 'left', fontSize: '0.9rem'
//     }}>
//       <AlertCircle size={18} style={{ flexShrink: 0 }} />
//       <div>
//         {message}
//         <a href="https://olt.iimtrichy.ac.in/SubjectAttendance" target="_blank"
//           rel="noopener noreferrer" style={{ display: 'block', marginTop: 6, color: 'inherit' }}>
//           Open attendance in OLT
//         </a>
//       </div>
//     </div>
//   );
// }

// function AttendanceLoading() {
//   const [seconds, setSeconds] = useState(0);
//   useEffect(() => {
//     const start = Date.now();
//     const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
//     return () => clearInterval(timer);
//   }, []);
//   return (
//     <div className="attendance-fetch-progress" role="status">
//       <RefreshCw size={36} color="var(--accent-gold)" className="spinning" />
//       <div className="fetch-progress-message">
//         Waiting for attendance from OLT…
//         <div aria-live="off">{seconds}s elapsed</div>
//       </div>
//     </div>
//   );
// }

// function AttendanceTab({
//   hasOltCreds,
//   showCredsForm,
//   setShowCredsForm,
//   saveCredentials,
//   attendanceData,
//   setAttendanceData,
//   attendanceError,
//   attendanceFetchedSection,
//   isFetchingAttendance,
//   fetchAttendance,
//   expandedSubject,
//   setExpandedSubject,
//   term,
//   setTerm,
//   section,
//   setSettingsSectionDraft,
//   setShowSettingsModal
// }) {
//   const errorNotice = <AttendanceError message={attendanceError} />;

//   if (!hasOltCreds || showCredsForm) {
//     return (
//       <CredentialForm
//         onSubmit={saveCredentials}
//         onCancel={() => {
//           setShowCredsForm(false);
//           trackEvent(
//             'action',
//             'cancel_creds_form'
//           );
//         }}
//         hasCreds={hasOltCreds}
//       />
//     );
//   }

//   if (!attendanceData && !isFetchingAttendance) {
//     return (
//       <div className="empty-state">
//         <ClipboardCheck
//           size={48}
//           color="var(--accent-gold)"
//           style={{
//             opacity: 0.5,
//             marginBottom: '1rem'
//           }}
//         />

//         <h3>View Your Attendance</h3>
//         {errorNotice}

//         <p>
//           Sync your live attendance directly from the OLT portal.
//         </p>

//         <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '15px', marginTop: '1.5rem' }}>
//           <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
//               <span style={{ fontSize: '0.9rem', fontWeight: 600 }}>Term:</span>
//               <select
//                 value={term}
//                 onChange={(e) => {
//                   setTerm(e.target.value);
//                   trackEvent('action', 'change_term', { to: e.target.value });
//                 }}
//                 style={{
//                   padding: '8px 12px',
//                   borderRadius: '8px',
//                   border: '1px solid #ddd',
//                   background: '#fff',
//                   color: '#333',
//                   fontSize: '0.9rem',
//                   fontWeight: 600,
//                   outline: 'none',
//                   cursor: 'pointer'
//                 }}
//               >
//                 <option value="Term-I">Term-I</option>
//                 <option value="Term-II">Term-II</option>
//               </select>
//           </div>
          
//           <div>
//               <button
//                 className="btn-submit"
//                 onClick={fetchAttendance}
//               >
//                 Fetch Now
//               </button>

//               <button
//                 className="btn-cancel"
//                 onClick={() => {
//                   setShowCredsForm(true);
//                   trackEvent(
//                     'button_click',
//                     'update_creds'
//                   );
//                 }}
//                 style={{
//                   marginLeft: '10px'
//                 }}
//               >
//                 Update Credentials
//               </button>
//           </div>
//         </div>
//       </div>
//     );
//   }

//   if (isFetchingAttendance) return <AttendanceLoading />;

//   let overallAttended = 0;
//   let overallTotal = 0;

//   Object.values(
//     attendanceData || {}
//   ).forEach(sub => {
//     if (sub.notStarted) return;
//     overallAttended += sub.attended;
//     overallTotal += sub.total;
//   });

//   const overallPercentage =
//     overallTotal > 0
//       ? (
//           (overallAttended / overallTotal) *
//           100
//         ).toFixed(1)
//       : 0;

//   const subjectCount =
//     Object.keys(attendanceData || {}).length;

//   const noRecordsMatched =
//     subjectCount === 0 ||
//     overallTotal === 0;

//   const sectionMismatch =
//     attendanceFetchedSection &&
//     attendanceFetchedSection !== section;

//   if (noRecordsMatched) {
//     return (
//       <div className="attendance-container">
//         <div className="creds-card mismatch-card">
//           {errorNotice}
//           <AlertCircle
//             size={40}
//             color="var(--accent-gold)"
//             style={{
//               marginBottom: '1rem'
//             }}
//           />

//           <h3>
//             No Attendance Records Found
//           </h3>

//           {sectionMismatch ? (
//             <p
//               style={{
//                 color: '#666',
//                 fontSize: '0.9rem',
//                 marginBottom: '1.5rem'
//               }}
//             >
//               We fetched attendance for{' '}
//               <strong>
//                 Section {attendanceFetchedSection}
//               </strong>
//               , but you're currently browsing{' '}
//               <strong>
//                 Section {section}
//               </strong>
//               . Attendance is always fetched for your actual class section. If that's still{' '}
//               {attendanceFetchedSection}, switch the timetable section back below. Otherwise, your OLT credentials may need updating.
//             </p>
//           ) : (
//             <p
//               style={{
//                 color: '#666',
//                 fontSize: '0.9rem',
//                 marginBottom: '1.5rem'
//               }}
//             >
//               We couldn't match your roll number in Section{' '}
//               {attendanceFetchedSection ||
//                 section}'s attendance records for {term}. This can happen if you recently browsed a different timetable section, selected a term with no scheduled classes, or if your saved OLT credentials have changed.
//             </p>
//           )}

//           <div
//             style={{
//               display: 'flex',
//               gap: '10px',
//               flexWrap: 'wrap',
//               justifyContent: 'center'
//             }}
//           >
//             {sectionMismatch && (
//               <button
//                 className="btn-submit"
//                 onClick={() => {
//                   setSettingsSectionDraft(
//                     attendanceFetchedSection
//                   );
//                   setShowSettingsModal(true);
//                   trackEvent(
//                     'action',
//                     'fix_section_mismatch'
//                   );
//                 }}
//               >
//                 Switch back to Section{' '}
//                 {attendanceFetchedSection}
//               </button>
//             )}

//             <button
//               className="btn-cancel"
//               onClick={() => setAttendanceData(null)}
//             >
//               Go Back
//             </button>

//             <button
//               className="btn-cancel"
//               onClick={() =>
//                 setShowCredsForm(true)
//               }
//             >
//               Update Credentials
//             </button>
//           </div>
//         </div>
//       </div>
//     );
//   }

//   return (
//     <div className="attendance-container">
//       <div
//         style={{
//           display: 'flex',
//           justifyContent: 'space-between',
//           alignItems: 'center',
//           flexWrap: 'wrap',
//           gap: '10px',
//           marginBottom: '10px'
//         }}
//       >
//         <h2
//           className="view-title"
//           style={{ margin: 0 }}
//         >
//           Attendance Overview
//         </h2>

//         <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
//           <select
//             value={term}
//             onChange={(e) => {
//               setTerm(e.target.value);
//               setAttendanceData(null);
//               trackEvent('action', 'change_term', { to: e.target.value });
//             }}
//             style={{
//               padding: '7px 12px',
//               borderRadius: '8px',
//               border: '1px solid #ddd',
//               background: '#fff',
//               color: '#333',
//               fontSize: '0.85rem',
//               fontWeight: '600',
//               outline: 'none',
//               cursor: 'pointer'
//             }}
//             disabled={isFetchingAttendance}
//           >
//             <option value="Term-I">Term-I</option>
//             <option value="Term-II">Term-II</option>
//           </select>
          
//           <button
//             onClick={fetchAttendance}
//             className="nav-btn"
//             style={{
//               margin: 0,
//               padding: '8px 12px',
//               border: '1px solid #ddd'
//             }}
//           >
//             <RefreshCw size={14} />
//             Sync
//           </button>
//         </div>
//       </div>

//       {errorNotice}
//       {attendanceError && (
//         <button className="btn-cancel" onClick={() => setShowCredsForm(true)}>
//           Update Credentials
//         </button>
//       )}

//       <div className="attendance-summary-card">
//         <div className="summary-stat">
//           <div className="value">
//             {overallAttended} / {overallTotal}
//           </div>

//           <div className="label">
//             Total Classes
//           </div>
//         </div>

//         <div className="summary-stat">
//           <div
//             className="value"
//             style={{
//               color:
//                 overallPercentage < 80
//                   ? '#ff4d4f'
//                   : '#4caf50'
//             }}
//           >
//             {overallPercentage}%
//           </div>

//           <div className="label">
//             Overall Avg
//           </div>
//         </div>
//       </div>

//       <div
//         style={{
//           display: 'flex',
//           flexDirection: 'column',
//           gap: '10px'
//         }}
//       >
//         {Object.entries(
//           attendanceData || {}
//         ).map(([subject, data], idx) => {
//           const isExp =
//             expandedSubject === subject;

//           const notStarted =
//             data.notStarted ||
//             (
//               !data.total &&
//               (data.classes || []).length === 0
//             );

//           const pct = notStarted
//             ? 0
//             : parseFloat(data.percentage) || 0;

//           const color = notStarted
//             ? '#9aa0a6'
//             : pct >= 80
//               ? '#4caf50'
//               : pct >= 75
//                 ? '#faad14'
//                 : '#ff4d4f';

//           return (
//             <div
//               key={idx}
//               className="subject-card"
//             >
//               <div
//                 className="subject-header"
//                 onClick={() => {
//                   setExpandedSubject(
//                     isExp ? null : subject
//                   );

//                   trackEvent(
//                     'action',
//                     isExp
//                       ? 'collapse_attendance'
//                       : 'expand_attendance'
//                   );
//                 }}
//               >
//                 <div className="subject-title">
//                   {subject}
//                 </div>

//                 <div className="subject-stats">
//                   {notStarted ? (
//                     <span
//                       style={{
//                         color: '#9aa0a6',
//                         fontWeight: 'bold',
//                         fontSize: '0.85rem',
//                         background: 'rgba(154,160,166,0.15)',
//                         padding: '4px 10px',
//                         borderRadius: '999px',
//                         whiteSpace: 'nowrap'
//                       }}
//                     >
//                       Not started
//                     </span>
//                   ) : (
//                     <>
//                       <span
//                         style={{
//                           fontWeight: 'bold',
//                           color: '#444'
//                         }}
//                       >
//                         {data.attended}/
//                         {data.total}
//                       </span>

//                       <div className="progress-bar">
//                         <div
//                           className="progress-fill"
//                           style={{
//                             width: `${pct}%`,
//                             background: color
//                           }}
//                         />
//                       </div>

//                       <span
//                         style={{
//                           color,
//                           fontWeight: 'bold',
//                           width: '45px',
//                           textAlign: 'right'
//                         }}
//                       >
//                         {data.percentage}%
//                       </span>
//                     </>
//                   )}

//                   {isExp ? (
//                     <ChevronUp
//                       size={16}
//                       color="#888"
//                     />
//                   ) : (
//                     <ChevronDown
//                       size={16}
//                       color="#888"
//                     />
//                   )}
//                 </div>
//               </div>

//               <div
//                 className={`class-list ${
//                   isExp ? 'expanded' : ''
//                 }`}
//               >
//                 {(data.classes || []).map(
//                   (cls, cIdx) => (
//                     <div
//                       key={cIdx}
//                       className="class-row"
//                     >
//                       <span
//                         style={{
//                           width: '40px'
//                         }}
//                       >
//                         {cls.class}
//                       </span>

//                       <span
//                         style={{
//                           flex: 1
//                         }}
//                       >
//                         {cls.date}
//                       </span>

//                       <span
//                         style={{
//                           flex: 1
//                         }}
//                       >
//                         {cls.time}
//                       </span>

//                       <span
//                         className={`status-badge status-${cls.status.toLowerCase()}`}
//                       >
//                         {cls.status}
//                       </span>
//                     </div>
//                   )
//                 )}

//                 {(data.classes || []).length === 0 && (
//                   <div
//                     style={{
//                       textAlign: 'center',
//                       color: '#888',
//                       padding: '10px'
//                     }}
//                   >
//                     {notStarted
//                       ? "Classes haven't started yet."
//                       : 'No records found.'}
//                   </div>
//                 )}
//               </div>
//             </div>
//           );
//         })}
//       </div>
//     </div>
//   );
// }

// export default AttendanceTab;
