import { useState } from 'react';
import { courseSummary } from './termThree';

const compactHeaders = ['Subject', 'Cr', 'Taught', 'Pre', 'Post', 'Guest', 'Total'];

export default function AcademicSummary({ section, source, electives, choice, electiveButton }) {
  const [selected, setSelected] = useState(null);
  const { headers, rows, credits } = courseSummary(source, electives, choice);
  if (!rows.length) return <div className="empty-state">No summary data available.</div>;

  return (
    <section className="academic-summary" aria-label="Academic overview">
      <header className="summary-heading">
        <h2 className="view-title">Section {section} · Term III</h2>
        {electiveButton}
      </header>
      <div className="table-container">
        <table className="erp-table" aria-label={`Section ${section} Term III credits and sessions`}>
          <thead>
            <tr>
              {headers.map((header, index) => (
                <th key={header} scope="col" aria-label={header} title={header}>
                  <span className="long-heading">{header}</span>
                  <span className="short-heading">{compactHeaders[index]}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(([name, ...values], index) => (
              <tr key={name}>
                <th scope="row">
                  <span className="course-name">{name.replace('Group ', 'Group\u00a0')}</span>
                  <button type="button" className="course-code" aria-label={name}
                    aria-pressed={selected === index}
                    onClick={() => setSelected(selected === index ? null : index)}>
                    {source.core[index]?.code || choice?.code || 'Elective'}
                  </button>
                </th>
                {values.map((value, col) => <td key={headers[col + 1]}>{value}</td>)}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Credits</th>
              <td>{credits}</td>
              <td colSpan={5}>Pre / Post = before / after midterm</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="code-key" aria-live="polite">
        {rows[selected]?.[0] || 'Tap a subject code for its full name.'}
      </p>
    </section>
  );
}
