// PGPM Student Manual 2026–27, pp. 9 and 21–22. These are the limits
// before a grade penalty for regular 90-minute sessions.
const limits = { 1: 1, 1.5: 1, 2: 2, 3: 3 };
const courses = {
  1: ['Business Ethics'],
  1.5: [
    'Marketing Management-II', 'The Entrepreneurial Manager',
    'Human Resources Management', 'Indian Economy and Policy'
  ],
  2: [
    'Macro Organizational Behaviour', 'Legal Aspects of Business',
    'Management Accounting', 'Research for Marketing Decisions'
  ],
  3: [
    'Business Statistics', 'Financial Reporting and Analysis', 'Managerial Communication',
    'Managerial Economics', 'Marketing Management -I', 'Micro Organizational Behaviour',
    'Corporate Finance', 'Information Systems for Managers', 'Macro Economics for Managers',
    'Operations Research for Managers', 'Strategy', 'Operations Management',
    'Financial Markets, Institutions, and Instruments', 'Managerial Computing',
    'Marketing Analytics', 'Supply Chain Planning'
  ]
};

const key = name => name.toLowerCase().replace(/behaviour/g, 'behavior').replace(/[^a-z0-9]/g, '');
const creditByCourse = new Map(Object.entries(courses).flatMap(([credits, names]) =>
  names.map(name => [key(name), Number(credits)])
));

export function absenceInfo(subject, report) {
  const credits = creditByCourse.get(key(subject));
  if (!credits) return null;
  const limit = limits[credits];
  const { total, attended } = report;
  const known = !report.notStarted && !report.timedOut && !report.unmatched && !report.unreadable &&
    Number.isInteger(total) && Number.isInteger(attended) && total > 0 && attended >= 0 && attended <= total;
  if (!known) return { credits, limit, missed: null, state: 'pending' };

  const missed = total - attended;
  const remaining = limit - missed;
  const state = remaining < 0 ? 'over' : remaining === 0 ? 'limit'
    : missed > 0 && remaining === 1 ? 'warning' : 'within';
  return { credits, limit, missed, state };
}
